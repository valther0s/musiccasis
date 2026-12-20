export const runtime = "nodejs";
export const maxDuration = 60;

export function GET() {
  return Response.json({ error: "not found" }, { status: 404 });
}

export const POST = GET;
