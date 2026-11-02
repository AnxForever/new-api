export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const key = url.pathname.replace(/^\/+/, "");

    if (url.pathname === "/health") {
      return Response.json({ ok: true, bucket: "chatgpt2api-images" });
    }

    if (!key) {
      return new Response("missing object key", { status: 400 });
    }

    const token = request.headers.get("x-upload-token") || url.searchParams.get("t");
    if (!env.UPLOAD_TOKEN || token !== env.UPLOAD_TOKEN) {
      return new Response("unauthorized", { status: 401 });
    }

    if (request.method === "PUT" || request.method === "POST") {
      const body = await request.arrayBuffer();
      if (!body.byteLength) {
        return new Response("empty body", { status: 400 });
      }
      await env.IMAGES.put(key, body, {
        httpMetadata: {
          contentType: request.headers.get("content-type") || "image/png",
          cacheControl: "public, max-age=31536000, immutable",
        },
      });
      return Response.json({
        ok: true,
        key,
        size: body.byteLength,
        url: `https://img.anxforever.cn/${key}`,
      });
    }

    if (request.method === "DELETE") {
      await env.IMAGES.delete(key);
      return Response.json({ ok: true, deleted: key });
    }

    const object = await env.IMAGES.get(key);
    if (!object) {
      return new Response("not found", { status: 404 });
    }
    return new Response(object.body, {
      headers: {
        "content-type": object.httpMetadata?.contentType || "application/octet-stream",
        "cache-control": "public, max-age=31536000, immutable",
        etag: object.httpEtag,
      },
    });
  },
};
