// Cloudflare Worker — واسط امن برای کلید هوش مصنوعی
// ۱) در Cloudflare: Workers & Pages ▸ Create ▸ Worker، این کد را جای کد پیش‌فرض بگذار
// ۲) Settings ▸ Variables and Secrets ▸ Add ▸ Secret با نام OPENAI_KEY و مقدار کلید واقعی
// ۳) آدرس Worker را در اپ: تنظیمات ▸ هوش مصنوعی ▸ سرویس «سازگار با OpenAI» ▸ Base URL = https://<name>.<sub>.workers.dev/v1
//    کلید داخل اپ هر مقداری می‌تواند باشد (مثلاً proxy)
export default {
  async fetch(request, env) {
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "content-type, authorization",
      "Access-Control-Allow-Methods": "POST, OPTIONS"
    };
    if (request.method === "OPTIONS") return new Response(null, { headers: cors });
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: cors });
    const url = new URL(request.url);
    const upstreamUrl = "https://api.openai.com" + (url.pathname === "/" ? "/v1/chat/completions" : url.pathname);
    const upstream = await fetch(upstreamUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + (env.OPENAI_KEY || "")
      },
      body: await request.text()
    });
    return new Response(await upstream.text(), {
      status: upstream.status,
      headers: { ...cors, "content-type": "application/json" }
    });
  }
};
