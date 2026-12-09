
'use strict';

// Tokens and resident records live only in memory.
// Google enforces Sheet ACLs.

function sheetCSV(values) {
    const width = values.reduce(
        (max, row) => Math.max(max, row.length),
        0
    );

    return values
        .filter(row => row.some(v => String(v).trim()))
        .map(row =>
            Array.from(
                { length: width },
                (_, i) =>
                    '"' +
                    String(row[i] ?? '').replace(/"/g, '""') +
                    '"'
            ).join(',')
        )
        .join('\n');
}

if (typeof module !== 'undefined') {
    module.exports = { sheetCSV };
}

if (typeof window !== 'undefined' && window.residentData) {

    const config = window.GOOGLE_SHEETS_CONFIG;
    const view = window.residentData;
    const button = document.getElementById('authorize');

    let generation = 0;
    let timer = null;
    let controller = null;

    function clear() {
        generation++;
        clearTimeout(timer);
        controller?.abort();
        controller = null;
        view.clear();
        button.disabled = false;
    }

    function wait(ms, signal) {
        return new Promise((resolve, reject) => {
            if (signal.aborted) {
                reject(new DOMException('Aborted', 'AbortError'));
                return;
            }

            function abort() {
                clearTimeout(id);
                reject(new DOMException('Aborted', 'AbortError'));
            }

            const id = setTimeout(() => {
                signal.removeEventListener('abort', abort);
                resolve();
            }, ms);

            signal.addEventListener('abort', abort, { once: true });
        });
    }

    async function request(url, token, signal) {

        const retryable = [429, 500, 502, 503, 504];

        for (let attempt = 0; attempt < 3; attempt++) {

            const response = await fetch(url, {
                headers: {
                    Authorization: 'Bearer ' + token
                },
                cache: 'no-store',
                credentials: 'omit',
                referrerPolicy: 'no-referrer',
                signal
            });

            if (response.ok) {
                return response.json();
            }

            if (
                retryable.includes(response.status) &&
                attempt < 2
            ) {
                view.status(
                    'Google 服務暫時忙碌，正在重新嘗試……'
                );

                await wait(
                    1000 * Math.pow(2, attempt),
                    signal
                );

                continue;
            }

            const messages = {
                400: '試算表讀取範圍或請求參數錯誤。',
                401: '授權已失效，請重新授權。',
                403: '這個帳號無權讀取試算表，或 Sheets API 尚未啟用。',
                404: '找不到指定的 Google 試算表。',
                429: 'Google API 使用量超過限制。',
                500: 'Google 伺服器發生內部錯誤。',
                502: 'Google 服務連線異常。',
                503: 'Google Sheets 服務暫時無法使用。',
                504: 'Google Sheets 服務回應逾時。'
            };

            throw Error(
                'Google Sheets API [' +
                response.status +
                ']：' +
                (messages[response.status] ||
                    '無法讀取試算表。')
            );
        }
    }

    button.onclick = () => {

        clear();

        if (!config?.clientId) {
            view.status('尚未設定 Google OAuth 用戶端 ID。');
            return;
        }

        if (!config?.spreadsheetId) {
            view.status('尚未設定 Google 試算表 ID。');
            return;
        }

        if (!window.google?.accounts?.oauth2) {
            view.status('Google 登入元件尚未載入，請稍後重試。');
            return;
        }

        const current = generation;

        button.disabled = true;

        view.status(
            '請在 Google 視窗選擇有試算表權限的帳號並授權。'
        );

        const client = google.accounts.oauth2.initTokenClient({

            client_id: config.clientId,

            scope:
                'https://www.googleapis.com/auth/spreadsheets.readonly',

            include_granted_scopes: false,

            error_callback: () => {
                if (current === generation) {
                    clear();
                    view.status(
                        '授權視窗已關閉或無法開啟，請重試。'
                    );
                }
            },

            callback: async result => {

                if (current !== generation) return;

                if (result.error || !result.access_token) {
                    clear();
                    view.status('未完成授權，未載入住戶資料。');
                    return;
                }

                controller = new AbortController();

                const signal = controller.signal;

                timer = setTimeout(() => {
                    clear();
                    view.status(
                        '授權已到期，資料已清除；請重新授權。'
                    );
                }, Math.max(
                    0,
                    (Number(result.expires_in) || 3600) * 1000 - 30000
                ));

                try {

                    view.status(
                        'Google 授權成功，正在確認試算表……'
                    );

                    const base =
                        'https://sheets.googleapis.com/v4/spreadsheets/' +
                        encodeURIComponent(config.spreadsheetId);

                    const meta = await request(
                        base + '?fields=sheets.properties',
                        result.access_token,
                        signal
                    );

                    const sheet = meta.sheets?.find(
                        s => s.properties.sheetId === config.sheetId
                    );

                    if (!sheet) {
                        throw Error('找不到指定的住戶資料分頁。');
                    }

                    if (current !== generation) return;

                    view.status('正在讀取住戶資料……');

                    // 保留原本最多 50,001 列、50 欄的限制，
                    // 但不超過試算表實際尺寸。
                    const grid = sheet.properties.gridProperties || {};

                    const maxRows = Math.min(
                        grid.rowCount || 50001,
                        50001
                    );

                    const maxCols = Math.min(
                        grid.columnCount || 50,
                        50
                    );

                    function columnName(n) {
                        let name = '';

                        while (n > 0) {
                            n--;
                            name =
                                String.fromCharCode(65 + n % 26) +
                                name;
                            n = Math.floor(n / 26);
                        }

                        return name;
                    }

                    const range =
                        "'" +
                        sheet.properties.title.replace(/'/g, "''") +
                        "'!A1:" +
                        columnName(maxCols) +
                        maxRows;

                    const data = await request(
                        base +
                        '/values/' +
                        encodeURIComponent(range) +
                        '?valueRenderOption=FORMATTED_VALUE',
                        result.access_token,
                        signal
                    );

                    if (current !== generation) return;

                    if (!Array.isArray(data.values) ||
                        !data.values.length) {
                        throw Error('Google 試算表未回傳任何資料。');
                    }

                    view.status('正在解析及建立住戶資料……');

                    const count = view.load(
                        sheetCSV(data.values)
                    );

                    view.status(
                        '已從 Google Sheet 載入 ' +
                        count +
                        ' 筆紀錄（' +
                        new Date().toLocaleTimeString('zh-TW') +
                        '）。重新整理或登出後清除。'
                    );

                } catch (error) {

                    if (current === generation) {
                        clear();

                        view.status(
                            '資料載入失敗：' + error.message
                        );
                    }

                } finally {

                    result.access_token = '';

                    if (current === generation) {
                        button.disabled = false;
                    }
                }
            }
        });

        try {
            client.requestAccessToken({
                prompt: 'select_account'
            });
        } catch {
            clear();

            view.status(
                '無法啟動 Google 授權，請確認網站來源設定。'
            );
        }
    };

    document.getElementById('logout').onclick = () => {
        clear();

        view.status(
            '已清除此網站的住戶資料；Google 帳號本身仍維持登入。'
        );
    };

    document.getElementById('clear').onclick =
        document.getElementById('logout').onclick;

    window.addEventListener('pagehide', clear);
}
