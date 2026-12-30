type JoinMessage = { id: string; type: number; author?: { id: string; bot?: boolean } };

const betaStart = "The Live Beta starts **January 11, 2027**.";

export function welcomeFor(message: JoinMessage) {
  const user = message.author;
  if (message.type !== 7 || !user || user.bot || !/^\d{17,20}$/.test(user.id)) return null;
  return {
    content: `Welcome to Rydr Live Beta, <@${user.id}>! 👋\n${betaStart}\n\n**Are you a Beta Rider or a Beta Driver?**\nChoose your Discord role below. You can join before downloading the app.`,
    allowed_mentions: { parse: [], users: [user.id] },
    nonce: message.id, enforce_nonce: true,
    components: buttons(user.id),
  };
}

export function welcomeChoice(id: unknown, userId: string) {
  if (id === "rydr-join:all:rider" || id === `rydr-join:${userId}:rider`) return "rider";
  if (id === "rydr-join:all:driver" || id === `rydr-join:${userId}:driver`) return "driver";
  return null;
}


function buttons(owner: string) {
  return [{ type: 1, components: ["Rider", "Driver"].map(role => ({
      type: 2, style: 1, label: `Beta ${role}`, custom_id: `rydr-join:${owner}:${role.toLowerCase()}`,
    })) }];
}

export const rolePanel = {
  content: `**Welcome to Rydr Live Beta! 👋**\n${betaStart}\n\nAre you a **Beta Rider** or a **Beta Driver**? Choose your Discord role below. No app or approval code needed. You can return here to switch roles anytime.`,
  components: buttons("all"),
  allowed_mentions: { parse: [] },
};

export async function selectCommunityRole(
  choice: "rider" | "driver",
  change: (role: "rider" | "driver", method: "PUT" | "DELETE") => Promise<void>,
) {
  await change(choice, "PUT");
  await change(choice === "rider" ? "driver" : "rider", "DELETE");
  return `You're all set! Your Discord role is Beta ${choice === "driver" ? "Driver" : "Rider"}.`;
}
