# Dot-super

[简体中文](../README.md) · **繁體中文** · [English](README.en.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

Dot-super 在本機儲存 Dot 對話、圖片與任務交接摘要。等待回覆時可以切換對話，隔天也能依照記錄接續工作。操作介面預設使用簡體中文。

[下載最新穩定版](https://github.com/yunwuee/Dot-super/releases/latest) · [更新記錄](../CHANGELOG.md)

![Dot-super 對話介面，圖中使用範例資料](preview.png)

> 這是獨立開發的用戶端，使用非公開的 Dot 房間介面。可用性取決於帳號權限和上游服務。模型推論需要連網。送出訊息時，內容、選取的歷史對話、交接摘要與當次附件會傳給 Dot。請勿貼上密碼或權杖。

## 開始使用

1. 安裝 Node.js 18 或以上版本，下載並解壓縮 ZIP。也可以執行 `git clone https://github.com/yunwuee/Dot-super.git`，再執行 `cd Dot-super`。無須安裝 npm 套件。
2. Windows 請按兩下 `start.cmd`，其他系統請在專案目錄執行 `node server.mjs`。
3. 開啟 [127.0.0.1:8790](http://127.0.0.1:8790)。未設定房間時仍可瀏覽本機記錄。

## 連接房間

將專案根目錄的 [config.example.json](../config.example.json) 複製為 `config.local.json`。在 `roomId` 填入您有權使用的房間 ID。如果連結含有 `/rooms/<id>`，只填 ID。`deviceId` 預設留空，有需要時再填入自己的裝置識別碼。環境變數 `DOT_ROOM_ID` 與 `OAI_DID` 優先。

服務預設從 `~/.codex/auth.json` 讀取本機登入資訊。可用 `CODEX_AUTH_PATH` 指定其他位置。登入檔請留在專案外。變更設定後重新啟動服務並重新整理頁面。

## 操作提示

- 按 **开启新对话**，選擇模型、思考等級與 1–4 個並行子代理。送出首則訊息後，該對話的設定就會固定。
- Enter 送出，Shift+Enter 換行。可貼上、拖放或用迴紋針按鈕加入最多 8 張圖片。主代理會將圖片內容轉述給子代理。
- Ctrl+K 或 ⌘K 搜尋標題與內文。方向鍵選取，Enter 開啟。滑鼠移到訊息上可以複製，程式碼區塊也能單獨複製。
- 同一房間依序處理對話，藍點為處理中，空心圓為排隊，綠點為新回覆，橘點為未完成。
- 按標題旁的狀態或 **查看任务记忆** 可檢視交接。原代理無法繼續時會嘗試重建並提供先前進度。較早的內容可能經過摘錄，相同房間共用遠端主代理。
- 在原分頁重新整理可復原任務和文字草稿，尚未送出的圖片不會保留。逾時後請先核對遠端是否已完成，以免重複執行。

## 更新與備份

按左下角版本號開啟 **版本与更新**。可手動檢查、略過版本或關閉自動檢查。頁面可見時，預設每 24 小時最多向 GitHub 匿名查詢一次穩定版。查詢不會附帶對話或登入憑證，GitHub 仍會收到一般網路請求資訊。設定 `DOT_SUPER_UPDATES=off` 可完全停用。程式不會自動安裝更新。

等待任務結束後，備份 `data/` 和 `config.local.json`。Git 版確認沒有未儲存的程式碼變更後，執行 `git pull --ff-only` 並重啟。ZIP 版請解壓縮到新目錄，停止舊服務後移入備份。

- `data/sessions/` 存放訊息、圖片與記憶。`data/records/` 存放 Markdown 和附件。刪除本機記錄不會清除遠端訊息。
- 服務只監聽本機。`UI_PORT`、`DOT_PORT` 預設為 8790、8802。傳送失敗時請檢查帳號權限、房間設定及 `logs/`。分享前請移除個人資訊。
- `npm test` 執行離線測試，`npm run verify` 檢查 Git 暫存區。公開前仍需人工複查。

輸入框樣式改編自 [DeepSeek chat-demo](https://github.com/deepseek-ai/chat-demo)，保留[原始 MIT 授權條款](../DeepSeek-LICENSE)。
