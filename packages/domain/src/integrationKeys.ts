/** A person's API keys, as the server lists them. Neither the token nor the signing secret is ever listed. */
export type IntegrationKeyScope = 'read' | 'write';

/** What a new key is asked for with (`POST /api/integration-keys`). */
export interface NewIntegrationKeyRequest {
  name: string;
  scope: IntegrationKeyScope;
  webhookTarget?: string;
}

export interface IssuedIntegrationKey {
  id: string;
  token: string;
  signingSecret?: string;
}

export interface IntegrationKeyView {
  id: string;
  name: string;
  scope: IntegrationKeyScope;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  personRef: string;
  webhookTarget: string | null;
}
