// 从正式原生快照读取受托控件。所有界面自动化对象都留在原生自动化线程。
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Windows.Automation;
using DeepSeek.Cua.Protocol;

namespace DeepSeek.Cua.Windows;

internal sealed partial class DeviceBridge
{
    private static bool CannotRead(Exception error) => error is InvalidOperationException or ElementNotAvailableException
        or COMException or NotSupportedException or ArgumentException or UnauthorizedAccessException;

    private static void RequireMember(AutomationElement element, nint id, string runtimeId)
    {
        if (runtimeId.Length == 0 || WindowNotifications.Id(element.GetRuntimeId()) != runtimeId)
            throw Reject("CONTROL_CHANGED");
        var window = AutomationElement.FromHandle(id);
        for (int depth = 0; element != null && depth <= 100; depth++)
        {
            if (Automation.Compare(element, window)) return;
            element = TreeWalker.ControlViewWalker.GetParent(element);
        }
        throw Reject("CONTROL_CHANGED");
    }

    private static string Clip(string text, int limit, out bool truncated)
    {
        truncated = text.Length > limit;
        if (!truncated) return text;
        if (limit > 0 && char.IsHighSurrogate(text[limit - 1])) limit--;
        return text.Substring(0, limit);
    }

    private static object ReadDocument(AutomationElement element, int limit, CancellationToken token)
    {
        if (!element.TryGetCurrentPattern(TextPattern.Pattern, out var raw))
        {
            if (!element.TryGetCurrentPattern(ValuePattern.Pattern, out var value))
                throw Reject("TEXT_UNAVAILABLE");
            var plain = Clip(((ValuePattern)value).Current.Value, limit, out var shortened);
            return new { text = plain, truncated = shortened, selectionAvailable = false, selectionTruncated = false };
        }
        var pattern = (TextPattern)raw;
        return TextPage(limit, pattern.DocumentRange.GetText, () =>
        {
            if (pattern.SupportedTextSelection == SupportedTextSelection.None) return null;
            return pattern.GetSelection().Take(129).Select(range => new Func<int, string>(range.GetText)).ToArray();
        }, token);
    }

    private static object TextPage(int limit, Func<int, string> document,
        Func<Func<int, string>[]?> selections, CancellationToken token)
    {
        var text = Clip(document(limit + 1), limit, out var truncated);
        var selection = new StringBuilder();
        var selectionTruncated = false;
        var selectionAvailable = false;
        try
        {
            if (selections() is { } ranges)
            {
                for (int index = 0; index < ranges.Length; index++)
                {
                    token.ThrowIfCancellationRequested();
                    if (index >= 128) { selectionTruncated = true; break; }
                    var left = limit - selection.Length;
                    selection.Append(Clip(ranges[index](left + 1), left, out selectionTruncated));
                    if (selectionTruncated) break;
                }
                selectionAvailable = true;
            }
        }
        catch (Exception error) when (CannotRead(error)) { selection.Clear(); }
        return new { text, truncated, selectionAvailable, selectionText = selection.ToString(), selectionTruncated };
    }

    private static object GridPage(int rowCount, int columnCount, int maxCells, int headers,
        Func<int, string?> header, Func<int, int, string?> read, CancellationToken token)
    {
        if (rowCount < 0 || columnCount < 0 || maxCells is < 1 or > 2000) throw Reject("INVALID_GRID");
        long total = (long)rowCount * columnCount;
        int count = (int)Math.Min(total, maxCells), budget = 20000, unavailable = 0;
        var cellTextTruncated = headers > maxCells;
        string? Take(string? value)
        {
            if (value == null) { unavailable++; return null; }
            var text = Clip(value, budget, out var shortened);
            cellTextTruncated |= shortened;
            budget -= text.Length;
            return text;
        }
        var columnHeaders = new string?[Math.Min(headers, maxCells)];
        for (int i = 0; i < columnHeaders.Length; i++)
        {
            token.ThrowIfCancellationRequested();
            columnHeaders[i] = Take(header(i));
        }
        var cells = new List<string?[]>();
        for (int index = 0; index < count;)
        {
            var row = new string?[Math.Min(columnCount, count - index)];
            for (int col = 0; col < row.Length; col++)
            {
                token.ThrowIfCancellationRequested();
                row[col] = Take(read(cells.Count, col));
            }
            cells.Add(row);
            index += row.Length;
        }
        return new { rowCount, columnCount, columnHeaders, cells, truncated = total > count, cellTextTruncated, unavailable };
    }

    private static object ReadGrid(AutomationElement element, int limit, CancellationToken token)
    {
        element.TryGetCurrentPattern(TablePattern.Pattern, out var table);
        element.TryGetCurrentPattern(GridPattern.Pattern, out var raw);
        var grid = raw as GridPattern ?? table as GridPattern ?? throw Reject("TABLE_UNAVAILABLE");
        AutomationElement[] headers = [];
        if (table is TablePattern pattern)
        {
            try { headers = pattern.Current.GetColumnHeaders() ?? []; }
            catch (Exception error) when (CannotRead(error)) { }
        }
        var cache = new CacheRequest { TreeScope = TreeScope.Element, AutomationElementMode = AutomationElementMode.None };
        cache.Add(AutomationElement.IsPasswordProperty);
        cache.Add(AutomationElement.NameProperty);
        cache.Add(ValuePattern.ValueProperty);
        string? Cell(Func<AutomationElement> get)
        {
            try
            {
                var item = get()?.GetUpdatedCache(cache);
                if (item == null || item.GetCachedPropertyValue(AutomationElement.IsPasswordProperty, true) is true) return null;
                return item.GetCachedPropertyValue(ValuePattern.ValueProperty, true) is string { Length: > 0 } text
                    ? text : item.GetCachedPropertyValue(AutomationElement.NameProperty, true) as string;
            }
            catch (Exception error) when (CannotRead(error)) { return null; }
        }
        return GridPage(grid.Current.RowCount, grid.Current.ColumnCount, limit, headers.Length,
            i => Cell(() => headers[i]), (r, c) => Cell(() => grid.GetItem(r, c)), token);
    }

    private async Task<object> ReadMaterial(string op, JsonElement args, CancellationToken token)
    {
        var document = op == "readText";
        var key = document ? "maxLength" : "maxCells";
        if (args.EnumerateObject().Any(f => f.Name is not ("windowId" or "elementId" or "origin") && f.Name != key))
            throw Reject("INVALID_ARGUMENT");
        var limit = document ? Limit(args, key, 20000, 20000) : Limit(args, key, 500, 2000);
        var id = checked((nint)args.GetProperty("windowId").GetInt64());
        var target = WindowIdentity.Read(id);
        var context = executor.Context(config, token);
        var (app, window, _) = Resolve(target, context);
        if (!app.Snapshots.TryGetValue(id, out var observed)) throw Reject("STALE_SNAPSHOT");
        var runtimeId = Text(args, "elementId").Replace('.', '/');
        return await context.Mta.Invoke(() =>
        {
            var element = Accessibility.Element(app, window, observed.Id, runtimeId, context).Element;
            void Check()
            {
                token.ThrowIfCancellationRequested();
                DesktopSession.RequireInteractive();
                RequireOrigin(args, target);
                if (!seen.TryGetValue(id, out var prior) || prior.Target != target || prior.Until <= Environment.TickCount64 ||
                    WindowIdentity.Read(id) != target) throw Reject("STALE_SNAPSHOT");
                RequireMember(element, id, runtimeId);
                if (element.Current.IsPassword) throw Reject("PASSWORD_PROTECTED");
            }
            Check();
            var result = document ? ReadDocument(element, limit, token) : ReadGrid(element, limit, token);
            Check();
            return result;
        }, token);
    }

    private static bool CheckMaterials()
    {
        string Sample(int max) => max < 0 || max > 8 ? throw Reject("TEXT_LIMIT") : "ABCDEFGHIJK".Substring(0, max);
        var document = Json(TextPage(7, Sample, () => [Sample, Sample], CancellationToken.None));
        if (Text(document, "text") != "ABCDEFG" || !Flag(document, "truncated") ||
            Text(document, "selectionText") != "ABCDEFG" || !Flag(document, "selectionTruncated")) return false;
        var selected = Json(TextPage(7, Sample, () => [_ => "ABC", Sample], CancellationToken.None));
        if (Text(selected, "selectionText") != "ABCABCD" || !Flag(selected, "selectionTruncated")) return false;
        var single = Json(GridPage(2, 2, 1, 0, _ => null, (_,_) => "字段", CancellationToken.None));
        var first = single.GetProperty("cells");
        if (!Flag(single, "truncated") || first.GetArrayLength() != 1 || first[0].GetArrayLength() != 1) return false;
        var full = Json(GridPage(2, 2, 4, 0, _ => null, (_,_) => new string('字', 8000), CancellationToken.None));
        if (Flag(full, "truncated") || !Flag(full, "cellTextTruncated") ||
            full.GetProperty("cells").EnumerateArray().Sum(row => row.EnumerateArray().Sum(TextLength)) != 20000) return false;
        if (Clip("甲😀乙", 2, out var shortened) != "甲" || !shortened) return false;
        var page = Json(GridPage(2, 2, 3, 1, _ => "列", (r,c) => r == 1 ? null : new string('文', 10001), CancellationToken.None));
        var cells = page.GetProperty("cells");
        if (cells.GetArrayLength() != 2 || cells[1].GetArrayLength() != 1 || cells[1][0].ValueKind != JsonValueKind.Null
            || TextLength(cells[0][1]) != 9998 || !Flag(page, "cellTextTruncated") || !Flag(page, "truncated")) return false;
        var empty = Json(GridPage(int.MaxValue, 0, 1, 0, _ => null, (_,_) => throw Reject("UNEXPECTED"), CancellationToken.None));
        return empty.GetProperty("cells").GetArrayLength() == 0;
        static int TextLength(JsonElement cell) => cell.GetString()!.Length;
    }
}
