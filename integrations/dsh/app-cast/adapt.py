"""锁定官方 App Cast（应用实时投屏）源码的私有像素传输适配。"""
from pathlib import Path
from shutil import copyfile


def change(file: Path, before: str, after: str) -> None:
    text = file.read_text(encoding="utf-8")
    if text.count(before) != 1:
        raise ValueError(f"官方投屏适配点变化：{file.name}，{before}")
    file.write_text(text.replace(before, after), encoding="utf-8", newline="\n")


def apply(directory: Path) -> None:
    copyfile(Path(__file__).with_name("PixelTransport.h"), directory / "PixelTransport.h")
    graphics = directory / "Graphics.h"
    change(graphics, '#include "dsh_frame_forwarding.h"', '#include "PixelTransport.h"')
    change(graphics, 'auto mutex = static_cast<IDXGIKeyedMutex*>(dsh_frame_forwarding_surface_keyed_mutex(surface));', '')
    change(graphics, 'if (!texture || !mutex)', 'if (!texture)')
    change(graphics, 'if (mutex->AcquireSync(0, timeout) != S_OK) throw std::runtime_error("Shared texture acquisition failed.");', '(void)timeout;')
    change(graphics, 'check_hresult(mutex->ReleaseSync(0));', '')
    protocol = directory / "Protocol.h"
    change(protocol, 'static std::mutex output;\n    std::lock_guard lock(output);\n    std::cout << to_string(event.Stringify()) << std::endl;',
           'auto text=to_string(event.Stringify());\n    voxcast::queue(std::vector<unsigned char>(text.begin(),text.end()),false);')
    main = directory / "Main.cpp"
    change(main, 'winrt::init_apartment(winrt::apartment_type::multi_threaded);',
           'winrt::init_apartment(winrt::apartment_type::multi_threaded);\n    _setmode(_fileno(stdout), _O_BINARY);\n    std::thread pixelWriter(voxcast::writer);')
    change(main, 'for (auto& entry : jobs) entry.second->cancel = true;',
           'for (auto& entry : jobs) entry.second->cancel = true;\n    jobs.clear(); voxcast::finish(); pixelWriter.join();')
    change(main, '#define NOMINMAX', '#define NOMINMAX\n#include <io.h>\n#include <fcntl.h>')
    change(main, 'if (op == "stop")', '''if (op == "viewport") {
                auto message=command.GetNamedObject(L"value");
                { std::lock_guard lock(voxcast::gate);
                  voxcast::viewports[cast]=to_string(message.Stringify()); }
                reply(id); continue;
            }
            if (op == "stop")''')
