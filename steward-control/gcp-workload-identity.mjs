const AZURE_IMDS = "http://169.254.169.254/metadata/identity/oauth2/token";
const GOOGLE_STS = "https://sts.googleapis.com/v1/token";
const GOOGLE_IAM_CREDENTIALS = "https://iamcredentials.googleapis.com/v1";
const CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";

function validProvider(value) {
  return /^projects\/[0-9]{6,30}\/locations\/global\/workloadIdentityPools\/[a-z][a-z0-9-]{2,31}\/providers\/[a-z][a-z0-9-]{2,31}$/.test(value);
}

function validServiceAccount(value) {
  return /^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/.test(value);
}

export class AzureToGcpTokenProvider {
  constructor({
    workloadIdentityProvider,
    serviceAccountEmail,
    azureTokenResource,
    azureManagedIdentityClientId = "",
    fetchImpl = globalThis.fetch,
    now = Date.now,
  }) {
    if (!validProvider(workloadIdentityProvider || "")) throw new Error("GCP_WIF_PROVIDER_INVALID");
    if (!validServiceAccount(serviceAccountEmail || "")) throw new Error("GCP_SERVICE_ACCOUNT_EMAIL_INVALID");
    if (typeof azureTokenResource !== "string" || azureTokenResource.length < 8 || azureTokenResource.length > 512) {
      throw new Error("GCP_WIF_AZURE_TOKEN_RESOURCE_INVALID");
    }
    if (azureManagedIdentityClientId && !/^[0-9a-f-]{36}$/i.test(azureManagedIdentityClientId)) {
      throw new Error("GCP_WIF_AZURE_MANAGED_IDENTITY_CLIENT_ID_INVALID");
    }
    this.provider = workloadIdentityProvider;
    this.serviceAccountEmail = serviceAccountEmail;
    this.azureTokenResource = azureTokenResource;
    this.azureManagedIdentityClientId = azureManagedIdentityClientId;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.cached = null;
  }

  async #azureSubjectToken() {
    const url = new URL(AZURE_IMDS);
    url.searchParams.set("api-version", "2018-02-01");
    url.searchParams.set("resource", this.azureTokenResource);
    if (this.azureManagedIdentityClientId) {
      url.searchParams.set("client_id", this.azureManagedIdentityClientId);
    }
    const response = await this.fetchImpl(url, { headers: { Metadata: "true" } });
    if (!response.ok) throw new Error(`GCP_WIF_AZURE_IMDS_HTTP_${response.status}`);
    const payload = await response.json();
    if (typeof payload.access_token !== "string" || payload.access_token.length < 100) {
      throw new Error("GCP_WIF_AZURE_TOKEN_INVALID");
    }
    return payload.access_token;
  }

  async #federatedToken(subjectToken) {
    const response = await this.fetchImpl(GOOGLE_STS, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        audience: `//iam.googleapis.com/${this.provider}`,
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
        scope: CLOUD_PLATFORM_SCOPE,
        subject_token: subjectToken,
        subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      }),
    });
    if (!response.ok) throw new Error(`GCP_WIF_STS_HTTP_${response.status}`);
    const payload = await response.json();
    if (typeof payload.access_token !== "string") throw new Error("GCP_WIF_STS_TOKEN_INVALID");
    return payload.access_token;
  }

  async #serviceAccountToken(federatedToken) {
    const response = await this.fetchImpl(
      `${GOOGLE_IAM_CREDENTIALS}/projects/-/serviceAccounts/${encodeURIComponent(this.serviceAccountEmail)}:generateAccessToken`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${federatedToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ scope: [CLOUD_PLATFORM_SCOPE], lifetime: "3600s" }),
      },
    );
    if (!response.ok) throw new Error(`GCP_WIF_IMPERSONATION_HTTP_${response.status}`);
    const payload = await response.json();
    const expiresAt = Date.parse(payload.expireTime || "");
    if (typeof payload.accessToken !== "string" || !Number.isFinite(expiresAt)) {
      throw new Error("GCP_WIF_IMPERSONATION_TOKEN_INVALID");
    }
    return { accessToken: payload.accessToken, expiresAt };
  }

  async get() {
    if (this.cached && this.cached.expiresAt - this.now() > 5 * 60 * 1_000) {
      return this.cached.accessToken;
    }
    const subjectToken = await this.#azureSubjectToken();
    const federatedToken = await this.#federatedToken(subjectToken);
    this.cached = await this.#serviceAccountToken(federatedToken);
    return this.cached.accessToken;
  }
}
