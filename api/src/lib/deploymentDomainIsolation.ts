export async function isolateDeploymentDomain<T>(domain: string, task: string, operation: () => Promise<T>) {
  try {
    return { ok: true as const, value: await operation() };
  } catch (error) {
    return { ok: false as const, warning: `Skipped ${task} for ${domain}; deployment continues. ${error instanceof Error ? error.message : String(error)}` };
  }
}
