import * as https from "https";

/**
 * USD→JPY の為替レートを取得する（公開の為替APIを1回叩くだけ。認証不要・
 * 個人データは一切送らない）。失敗時は null。
 * frankfurter(ECB) を主、open.er-api をフォールバックに使う。
 */
function getJson(url: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: 6000 }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

export async function fetchUsdJpy(): Promise<number | null> {
  try {
    const j = (await getJson(
      "https://api.frankfurter.app/latest?from=USD&to=JPY"
    )) as { rates?: { JPY?: number } };
    const r = j?.rates?.JPY;
    if (typeof r === "number" && r > 0) return r;
  } catch {
    /* フォールバックへ */
  }
  try {
    const j = (await getJson("https://open.er-api.com/v6/latest/USD")) as {
      rates?: { JPY?: number };
    };
    const r = j?.rates?.JPY;
    if (typeof r === "number" && r > 0) return r;
  } catch {
    /* 失敗 */
  }
  return null;
}
