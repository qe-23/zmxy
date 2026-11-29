# 造梦西游4 离线版 —— iOS 构建仓库

CI 只编译二进制（cocos2d-x 3.6.1 + SpiderMonkey 33 + jsb 绑定），
美术资源 `res/` 不进仓库，在本地组装阶段补进 `.app`。

## 目录

```
frameworks/js-bindings/     引擎 + jsb 源码 + arm64 版 libjs_static.a
frameworks/runtime-src/     AppDelegate / AppController / Xcode 工程
src/  script/  *.js         游戏脚本（离线改造层）
.github/workflows/ios.yml   macOS 云端编译
tools/assemble.py           Windows 本地组装 ipa
```

## 一、推送

```powershell
cd F:\Users\26289\Downloads\gz\dj\_build\ios
.\push.ps1 -Repo https://github.com/<你的用户名>/zmxy4-ios.git
```

首次推送约 542MB，走代理。

## 二、云端编译

仓库推送后：

1. 打开 `https://github.com/<用户名>/zmxy4-ios/actions`
2. 左侧 `build-ios` → `Run workflow`
3. 等 20~40 分钟
4. 跑完在页面底部下载 `ios-build` artifact

里面是 `HelloJavascript.app.zip` 和 `build.log`。

## 三、本地组装

```powershell
cd F:\Users\26289\Downloads\gz\dj\_build\ios
Expand-Archive .\HelloJavascript.app.zip -DestinationPath .\stage -Force

& "F:\Users\26289\Downloads\gz\dj\.runtime\py312\python.exe" tools\assemble.py `
  --app  .\stage\HelloJavascript.app `
  --game F:\Users\26289\Downloads\gz\dj\_build\game `
  --out  F:\Users\26289\Desktop\造梦西游4.ipa `
  --icon F:\Users\26289\Downloads\gz\dj\.runtime\icon\app.ico
```

产出的 ipa 内部已经是 `Payload/HelloJavascript.app`，含 res/、src/、script/、
图标、改好的 Info.plist，只差签名。

## 四、签名安装

方式 A：Sideloadly（最简单）

1. 装 iTunes + Sideloadly
2. iPhone 连电脑，Sideloadly 拖入 `造梦西游4.ipa`
3. 填 Apple ID，点 Start
4. 手机「设置 → 通用 → VPN与设备管理」信任证书
5. iOS 17+ 还要在「设置 → 隐私与安全性 → 开发者模式」打开并重启

方式 B：zsign（已有证书时）

```powershell
zsign.exe -k cert.p12 -p <证书密码> -m app.mobileprovision `
          -o 已签名.ipa 造梦西游4.ipa
```

免费 Apple ID 签名 7 天过期，到期重签。

## 五、编译失败怎么看

`build.log` 里搜 `error:`，前 10 条通常就是根因。
2015 年的工程在新 Xcode 上常见三类问题：

- `unknown type name 'xxx'`：头文件顺序 / SDK 移除了旧 API
- `Undefined symbols`：某个 external 库没链上（改 pbxproj 的 path）
- `building for iOS, but linking in object file built for macOS`：子工程 ARCHS 还是老值

把 `build.log` 发我，按错误逐条修 pbxproj。
