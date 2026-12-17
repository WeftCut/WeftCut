#include <node_api.h>
#include <CoreFoundation/CoreFoundation.h>
#include <cstdint>
#include <string>
extern "C" void *make_player(const char*,uint32_t,uint32_t);
extern "C" void *draw_next(void*);
extern "C" void close_player(void*);

// Single in-flight lease. Never accept a pointer from the renderer.
static void *player=nullptr,*lease=nullptr;
static napi_value fail(napi_env e,const char *s){napi_throw_error(e,nullptr,s);return nullptr;}
static napi_value call(napi_env e,napi_callback_info info){
    napi_value arg[1],ret;
    size_t count=1;
    napi_get_cb_info(e,info,&count,arg,nullptr,nullptr);
    if(lease)return fail(e,"outstanding lease");
    if(!player){
        char path[4096];
        size_t n;
        if(!count||napi_get_value_string_utf8(e,arg[0],path,sizeof path,&n)!=napi_ok||n==sizeof path-1)
            return fail(e,"expected local fixture path");
        player=make_player(path,1920,1080);
        if(!player)return fail(e,"open");
    }
    lease=draw_next(player);
    if(!lease)return fail(e,"no output");
    if(napi_create_buffer_copy(e,sizeof lease,&lease,nullptr,&ret)!=napi_ok){
        CFRelease(lease);lease=nullptr;return fail(e,"buffer");
    }
    return ret;
}
static napi_value release(napi_env e,napi_callback_info){
    if(!lease)return fail(e,"duplicate release");
    CFRelease(lease);lease=nullptr;return nullptr;
}
static napi_value closeSession(napi_env e,napi_callback_info){
    if(lease)return fail(e,"still in flight");
    if(player)close_player(player);
    player=nullptr;return nullptr;
}
NAPI_MODULE_INIT(){
    napi_property_descriptor methods[]={
        {"next",nullptr,call,nullptr,nullptr,nullptr,napi_default,nullptr},
        {"release",nullptr,release,nullptr,nullptr,nullptr,napi_default,nullptr},
        {"close",nullptr,closeSession,nullptr,nullptr,nullptr,napi_default,nullptr}};
    napi_define_properties(env,exports,3,methods);
    return exports;
}
