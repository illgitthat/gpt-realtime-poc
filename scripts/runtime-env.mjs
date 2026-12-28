export const runtimeEnvNames = [
  "AZURE_OPENAI_BASE_URL",
  "AZURE_OPENAI_API_KEY",
  "AZURE_OPENAI_DEPLOYMENT_NAME",
  "AZURE_OPENAI_REASONING_DEPLOYMENT_NAME",
  "WEBIQ_API_KEY",
  "WEBIQ_MCP_URL",
  "INCLUDE_INPUT_AUDIO",
];

function cleanHttpsUrl(value) {
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
  return url;
}

export function readRuntimeEnv(environment) {
  const settings = {};
  for (const name of runtimeEnvNames) {
    const value = environment[name];
    if (value !== undefined && (typeof value !== "string" || /[\r\n]/.test(value))) {
      throw new Error(`${name} must be a single-line string.`);
    }
    const trimmed = value?.trim();
    if (trimmed) settings[name] = trimmed;
  }
  if (!settings.AZURE_OPENAI_BASE_URL || !settings.AZURE_OPENAI_API_KEY) {
    throw new Error("AZURE_OPENAI_BASE_URL and AZURE_OPENAI_API_KEY are required.");
  }
  const url = cleanHttpsUrl(settings.AZURE_OPENAI_BASE_URL);
  if (!url?.pathname.replace(/\/+$/, "").endsWith("/openai/v1")) {
    throw new Error("AZURE_OPENAI_BASE_URL must be an HTTPS general gateway URL ending in /openai/v1.");
  }
  if (settings.WEBIQ_MCP_URL && !cleanHttpsUrl(settings.WEBIQ_MCP_URL)) {
    throw new Error("WEBIQ_MCP_URL must be a clean HTTPS URL without credentials, query, or fragment.");
  }
  if (settings.INCLUDE_INPUT_AUDIO && !["true", "false"].includes(settings.INCLUDE_INPUT_AUDIO.toLowerCase())) {
    throw new Error("INCLUDE_INPUT_AUDIO must be 'true' or 'false'.");
  }
  if (settings.INCLUDE_INPUT_AUDIO) {
    settings.INCLUDE_INPUT_AUDIO = settings.INCLUDE_INPUT_AUDIO.toLowerCase();
  }
  settings.AZURE_OPENAI_BASE_URL = settings.AZURE_OPENAI_BASE_URL.replace(/\/+$/, "");
  settings.AZURE_OPENAI_DEPLOYMENT_NAME ||= "gpt-live-1.2";
  settings.AZURE_OPENAI_REASONING_DEPLOYMENT_NAME ||= "gpt-6-luna";
  return settings;
}

export function readDeploymentEnv(value, name) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} must be a nonempty JSON secret before deployment.`);
  }
  let settings;
  try {
    settings = JSON.parse(value);
  } catch {
    throw new Error(`${name} must contain valid JSON.`);
  }
  if (
    !settings || Array.isArray(settings) || typeof settings !== "object" ||
    Object.keys(settings).some((name) => !runtimeEnvNames.includes(name))
  ) {
    throw new Error(`${name} may contain only the documented runtime environment variables.`);
  }
  return readRuntimeEnv(settings);
}

export function deploymentChildEnv(environment) {
  const result = { ...environment };
  for (const name of [...runtimeEnvNames, "LIVE_PREVIEW_ENV", "LIVE_PRODUCTION_ENV"]) {
    delete result[name];
  }
  return result;
}
