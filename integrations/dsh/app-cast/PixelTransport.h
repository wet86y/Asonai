// 项目私有像素输出适配。复用官方捕获循环，不实现或冒充官方共享纹理协议。
#pragma once
#include <windows.h>
#include <d3d11.h>
#include <winrt/base.h>
#include <atomic>
#include <condition_variable>
#include <deque>
#include <map>
#include <mutex>
#include <thread>
#include <vector>
#include <string>
#include <iostream>

namespace voxcast {
inline std::mutex gate;
inline std::condition_variable wake;
inline std::deque<std::vector<unsigned char>> controls;
inline std::vector<unsigned char> latest;
inline bool stopping=false;
inline void finish(){std::lock_guard lock(gate);stopping=true;wake.notify_all();}
inline std::map<std::string,std::string> viewports;
inline void queue(std::vector<unsigned char> data,bool frame) {
    std::lock_guard lock(gate);
    if(frame) latest=std::move(data);
    else {if(controls.size()>=16)throw std::runtime_error("App Cast control queue full");controls.push_back(std::move(data));}
    wake.notify_one();
}
inline void integer(std::vector<unsigned char>& out,uint32_t n) {
    for(int shift=24;shift>=0;shift-=8)out.push_back(static_cast<unsigned char>(n>>shift));
}
inline void writer() {
    for(;;) {
        std::vector<unsigned char> data;
        {std::unique_lock lock(gate);wake.wait(lock,[]{return stopping||!controls.empty()||!latest.empty();});
         if(stopping&&controls.empty()&&latest.empty())return;
         if(!controls.empty()){data=std::move(controls.front());controls.pop_front();}else data.swap(latest);}
        unsigned char size[4];auto n=static_cast<uint32_t>(data.size());
        for(int i=0;i<4;i++)size[i]=static_cast<unsigned char>(n>>(24-8*i));
        std::cout.write(reinterpret_cast<char*>(size),4);
        std::cout.write(reinterpret_cast<char*>(data.data()),data.size());std::cout.flush();
        if(!std::cout)ExitProcess(5);
    }
}
}
struct dsh_frame_forwarding_connect_options {uint32_t timeout_ms;void* cancellation_context;int(*cancelled)(void*);};
struct dsh_frame_forwarding_event {const char* text;};
struct dsh_frame_forwarding_surface {winrt::com_ptr<ID3D11Texture2D> texture,staging;uint32_t width{},height{};};
struct dsh_frame_forwarding_client {
    winrt::com_ptr<ID3D11Device> device;winrt::com_ptr<ID3D11DeviceContext> context;
    dsh_frame_forwarding_surface surface;std::string cast,viewport;
};
constexpr size_t DSH_FRAME_FORWARDING_TEXT_CAPACITY=1024;
inline dsh_frame_forwarding_client* dsh_frame_forwarding_connect_with_options(const char* cast,const dsh_frame_forwarding_connect_options*,char*,size_t) {
    auto client=std::make_unique<dsh_frame_forwarding_client>();client->cast=cast;
    winrt::check_hresult(D3D11CreateDevice(nullptr,D3D_DRIVER_TYPE_HARDWARE,nullptr,D3D11_CREATE_DEVICE_BGRA_SUPPORT,
        nullptr,0,D3D11_SDK_VERSION,client->device.put(),nullptr,client->context.put()));
    return client.release();
}
inline void dsh_frame_forwarding_close(dsh_frame_forwarding_client* client) {delete client;}
inline void* dsh_frame_forwarding_device(dsh_frame_forwarding_client* client) {return client->device.get();}
inline int dsh_frame_forwarding_send(dsh_frame_forwarding_client*,const char*) {return 1;}
inline int dsh_frame_forwarding_trim(dsh_frame_forwarding_client* client) {client->surface={};return 1;}
inline int dsh_frame_forwarding_poll(dsh_frame_forwarding_client* client,uint32_t delay,dsh_frame_forwarding_event* event) {
    std::this_thread::sleep_for(std::chrono::milliseconds(std::min(delay,50u)));
    std::lock_guard lock(voxcast::gate);
    auto found=voxcast::viewports.find(client->cast);
    std::string value=found==voxcast::viewports.end()?R"({"type":"viewport","requestId":"initial","viewport":{"version":1,"width":1080,"height":1080,"visible":true}})":found->second;
    if(value==client->viewport)return 0;
    client->viewport=std::move(value);event->text=client->viewport.c_str();return 1;
}
inline dsh_frame_forwarding_surface* dsh_frame_forwarding_acquire(dsh_frame_forwarding_client* client,uint32_t width,uint32_t height) {
    if(!width||!height||width>1080||height>1080)throw std::runtime_error("App Cast pixel bounds exceeded");
    auto& surface=client->surface;
    if(surface.width!=width||surface.height!=height) {
        surface={};surface.width=width;surface.height=height;
        D3D11_TEXTURE2D_DESC desc{};desc.Width=width;desc.Height=height;desc.MipLevels=desc.ArraySize=desc.SampleDesc.Count=1;
        desc.Format=DXGI_FORMAT_B8G8R8A8_UNORM;desc.BindFlags=D3D11_BIND_RENDER_TARGET;
        winrt::check_hresult(client->device->CreateTexture2D(&desc,nullptr,surface.texture.put()));
        desc.BindFlags=0;desc.Usage=D3D11_USAGE_STAGING;desc.CPUAccessFlags=D3D11_CPU_ACCESS_READ;
        winrt::check_hresult(client->device->CreateTexture2D(&desc,nullptr,surface.staging.put()));
    }
    return &surface;
}
inline void* dsh_frame_forwarding_surface_native(dsh_frame_forwarding_surface* surface) {return surface->texture.get();}
inline int dsh_frame_forwarding_submit_latest(dsh_frame_forwarding_client* client,dsh_frame_forwarding_surface* surface,uint64_t,const char*) {
    client->context->CopyResource(surface->staging.get(),surface->texture.get());
    D3D11_MAPPED_SUBRESOURCE data{};
    winrt::check_hresult(client->context->Map(surface->staging.get(),0,D3D11_MAP_READ,0,&data));
    std::vector<unsigned char> frame;frame.reserve(8+surface->width*surface->height*4);
    voxcast::integer(frame,surface->width);voxcast::integer(frame,surface->height);
    for(uint32_t y=0;y<surface->height;y++) {
        auto row=static_cast<unsigned char*>(data.pData)+y*data.RowPitch;
        frame.insert(frame.end(),row,row+surface->width*4);
    }
    client->context->Unmap(surface->staging.get(),0);
    voxcast::queue(std::move(frame),true);return 1;
}
