/** Shared MIT-licensed client: profullstack/auth-system@3a2cf436c5cc0eda4d8a56bcfc27c1d78399a540. */
export interface DeviceSession {
  issuer: string;
  client_id: string;
  access_token: string;
  token_type: 'Bearer';
  expires_at: number;
  token_endpoint: string;
  revocation_endpoint?: string;
  scope?: string;
}
export function deviceLogin(options: {
  issuer: string;
  clientId: string;
  scope: string;
  deviceAuthorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint: string;
  store: { save: (session: DeviceSession) => Promise<void> };
  prompt: (approval: { userCode: string; verificationUri: string; expiresIn: number }) => void;
}): Promise<DeviceSession>;
