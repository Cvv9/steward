export class RegistryCleanerRouter {
  constructor(cleaners) {
    this.cleaners = cleaners;
  }

  #forRegistry(registryId) {
    const cleaner = this.cleaners.find((candidate) => candidate.supportsRegistry(registryId));
    if (!cleaner) {
      throw Object.assign(new Error("registry cleanup provider is not configured"), { statusCode: 503 });
    }
    return cleaner;
  }

  #forPlan(plan) {
    const cleaner = this.cleaners.find((candidate) => candidate.provider === plan?.provider);
    if (!cleaner) throw new Error("REGISTRY_CLEANUP_PROVIDER_UNAVAILABLE");
    return cleaner;
  }

  plan(input) {
    return this.#forRegistry(input.registryId).plan(input);
  }

  apply(plan) {
    return this.#forPlan(plan).apply(plan);
  }
}
