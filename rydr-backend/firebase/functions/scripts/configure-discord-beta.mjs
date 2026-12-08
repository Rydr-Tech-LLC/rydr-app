const token = process.env.DISCORD_BETA_BOT_TOKEN;
if (!token) throw new Error("Supply DISCORD_BETA_BOT_TOKEN through the environment.");

const appId = "1524506206113366189";
const guildId = "1521954500498165840";
const api = "https://discord.com/api/v10";
const headers = { Authorization: `Bot ${token}`, "Content-Type": "application/json" };
const request = (path, options) => fetch(`${api}${path}`, { ...options, headers, signal: AbortSignal.timeout(10_000) });

const app = await request("/applications/@me");
if (!app.ok || (await app.json()).id !== appId) throw new Error("The token must belong to the Rydr Assistant app.");
const roleResponse = await request(`/guilds/${guildId}/roles`);
if (!roleResponse.ok) throw new Error(`Could not read roles from Rydr Live Beta (${roleResponse.status}).`);
const roles = await roleResponse.json();

for (const type of ["Rider", "Driver"]) {
  const matches = roles.filter(({ name }) => name === `Beta ${type}` || name.endsWith(` Beta ${type}`));
  if (matches.length !== 1 || matches[0].managed) throw new Error(`Expected one assignable Beta ${type} role.`);
  console.log(`DISCORD_BETA_${type.toUpperCase()}_ROLE_ID=${matches[0].id}`);
}

if (process.argv.includes("--register")) {
  const result = await request(`/applications/${appId}/guilds/${guildId}/commands`, {
    method: "POST",
    body: JSON.stringify({ name: "verify", description: "Connect your approved Rydr beta account to Discord", type: 1 }),
  });
  if (!result.ok) throw new Error(`Could not register /verify (${result.status}).`);
  console.log("Registered /verify in Rydr Live Beta.");
}
