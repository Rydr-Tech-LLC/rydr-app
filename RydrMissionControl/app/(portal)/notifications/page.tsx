import { redirect } from "next/navigation";
import { getMissionControlSession } from "@/lib/session";
import { currentWorkspace } from "@/lib/workspace";
import Notifications from "./Notifications";
export const dynamic = "force-dynamic";
export default async function Page() {
  if (!await getMissionControlSession()) redirect("/login");
  if (await currentWorkspace() !== "live-beta") redirect("/workspaces/live-beta/notifications");
  return <Notifications />;
}
