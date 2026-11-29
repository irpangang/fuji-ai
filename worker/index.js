export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return Response.json({
        ok: true,
        app: "FUJI AI",
        worker: true,
        database: Boolean(env.DB)
      });
    }

    if (url.pathname === "/api/db-check") {
      try {
        const result = await env.DB.prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
        ).all();

        return Response.json({
          ok: true,
          tables: result.results
        });
      } catch (error) {
        return Response.json({
          ok: false,
          error: "Database query failed"
        }, { status: 500 });
      }
    }

    return env.ASSETS.fetch(request);
  }
};
