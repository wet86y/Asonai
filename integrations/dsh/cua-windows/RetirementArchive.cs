using System.IO;
using System.Text;

namespace DeepSeek.Cua.Windows;

internal sealed partial class DeviceBridge
{
    internal void CloseRetirementArchive() => retiredPrograms.Dispose();

    // 私有管道串行派发。每个桶只保留链头和最大编号，完整键及区间始终精确比较。
    private sealed class RetirementArchive : IDisposable
    {
        private const int Buckets = 1024;
        private (long End, long Maximum)[]? index;
        private FileStream? file;
        private (string Key, long Number, bool Found)? cached;
        public void Dispose() => file?.Dispose();

        private static FileStream Open()
        {
            // 安装和独立构建均位于 app 或 build 下的 tools/dsh-cua/win-x64。
            var tools = new DirectoryInfo(AppDomain.CurrentDomain.BaseDirectory).Parent?.Parent;
            if (tools?.Name != "tools" || tools.Parent?.Parent is not DirectoryInfo root)
                throw new IOException("无法定位电脑控制组件的本机临时目录。");
            var temp = Directory.CreateDirectory(Path.Combine(root.FullName, "tmp"));
            if ((temp.Attributes & FileAttributes.ReparsePoint) != 0)
                throw new IOException("无法使用重定向的本机临时目录。");
            return new FileStream(Path.Combine(temp.FullName, $"cua-{Guid.NewGuid():N}.tmp"),
                FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None, 4096,
                FileOptions.DeleteOnClose);
        }

        private static int Bucket(string key, long number) =>
            (key.GetHashCode() & (Buckets - 1)) + (number < 0 ? Buckets : 0);

        internal void Append(IEnumerable<(string Key, long First, long Last)> records)
        {
            file ??= Open();
            var next = index == null ? new (long End, long Maximum)[Buckets * 2] :
                ((long End, long Maximum)[])index.Clone();
            using var buffer = new MemoryStream();
            using var writer = new BinaryWriter(buffer, Encoding.UTF8, true);
            long initial = file.Length;
            foreach (var group in records.GroupBy(row => Bucket(row.Key, row.First))) {
                var start = initial + buffer.Position;
                var previous = next[group.Key];
                writer.Write(previous.End);
                writer.Write(group.Count());
                long maximum = previous.Maximum;
                foreach (var row in group) {
                    writer.Write(row.Key);
                    writer.Write(row.First);
                    writer.Write(row.Last);
                    maximum = Math.Max(maximum, row.Last);
                }
                // 零表示空链，偏移从一开始。
                next[group.Key] = (start + 1, maximum);
            }
            file.Position = file.Length;
            file.Write(buffer.GetBuffer(), 0, checked((int)buffer.Length));
            file.Flush();
            index = next;
            cached = null;
        }

        internal bool Contains(string key, long number)
        {
            if (index == null || file == null) return false;
            var entry = index[Bucket(key, number)];
            if (entry.End == 0 || number > entry.Maximum) return false;
            if (cached is { } hit && hit.Key == key && hit.Number == number) return hit.Found;
            using var reader = new BinaryReader(file, Encoding.UTF8, true);
            long offset = entry.End;
            while (offset > 0) {
                file.Position = offset - 1;
                offset = reader.ReadInt64();
                int count = reader.ReadInt32();
                for (int i = 0; i < count; i++) {
                    string stored = reader.ReadString();
                    long first = reader.ReadInt64(), last = reader.ReadInt64();
                    if (key == stored && number >= first && number <= last) {
                        cached = (key, number, true);
                        return true;
                    }
                }
            }
            cached = (key, number, false);
            return false;
        }
    }
}
