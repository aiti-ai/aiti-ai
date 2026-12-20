import { NextResponse } from "next/server";
import {
  cancelProvisioning,
  getProvisioningSnapshot,
  retryProvisioning,
} from "@/lib/worktree-provisioning";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// GET /api/worktrees/provisioning/[id] → current snapshot (or the persisted one after a restart).
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const snapshot = await getProvisioningSnapshot(id);
  if (!snapshot) return NextResponse.json({ error: "Provisioning job not found" }, { status: 404 });
  return NextResponse.json(snapshot);
}

// POST /api/worktrees/provisioning/[id]  body: { action: "cancel" | "retry" }
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const body = await req.json().catch(() => ({})) as { action?: unknown };
  if (body.action === "cancel") {
    const snapshot = await getProvisioningSnapshot(id);
    if (!snapshot) return NextResponse.json({ error: "Provisioning job not found" }, { status: 404 });
    if (!cancelProvisioning(id)) {
      return NextResponse.json({ code: "not_running", error: "The job already finished" }, { status: 409 });
    }
    return NextResponse.json({ state: "cancelling" }, { status: 202 });
  }
  if (body.action === "retry") {
    const retried = retryProvisioning(id);
    if (!retried) {
      return NextResponse.json(
        { code: "not_retryable", error: "Only failed, cancelled or interrupted jobs can be retried" },
        { status: 409 },
      );
    }
    return NextResponse.json(retried);
  }
  return NextResponse.json({ error: "action must be cancel or retry" }, { status: 400 });
}
