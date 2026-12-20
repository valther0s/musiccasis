import { after } from "next/server";
import { handleGet, handlePost, type ApiApp } from "@/lib/api";
import { createSweeper } from "@/lib/cleanup";
import { loadConfig } from "@/lib/config";
import { createDeps } from "@/lib/deps";

export const runtime = "nodejs";
export const maxDuration = 60;

let appPromise: Promise<ApiApp> | null = null;

function getApp(): Promise<ApiApp> {
  if (!appPromise) {
    appPromise = (async () => {
      const config = loadConfig();
      const deps = createDeps(config);
      return {
        deps,
        publicUrlOverride: config.publicUrl || undefined,
        sweep: createSweeper(deps),
        schedule: (task) => after(task),
      };
    })();
  }
  return appPromise;
}

interface RouteContext {
  params: Promise<{ path?: string[] }>;
}

export async function GET(request: Request, context: RouteContext): Promise<Response> {
  const segments = (await context.params).path ?? [];
  return handleGet(request, segments, await getApp());
}

export async function POST(request: Request, context: RouteContext): Promise<Response> {
  const segments = (await context.params).path ?? [];
  return handlePost(request, segments, await getApp());
}
