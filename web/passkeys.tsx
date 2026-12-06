import { useCallback, useEffect, useState } from "react";
import { request } from "./api.ts";
import { Button, ErrorText, useAction } from "./ui.tsx";

interface Passkey {
  id: string;
  label: string;
  created_at: string;
  last_used_at: string;
  revoked_at: string | null;
}
export function Passkeys() {
  const [keys, setKeys] = useState<Passkey[]>([]);
  const { busy, error, run } = useAction();
  const load = useCallback(async () => setKeys(await request<Passkey[]>("/api/passkeys")), []);
  useEffect(() => {
    void run(load);
  }, [load, run]);
  return (
    <section className="page-section" aria-labelledby="passkeys-title">
      <div className="section-head">
        <div>
          <h2 id="passkeys-title">Passkeys</h2>
          <p>
            Browsers stay signed in while you use AllGather. After 30 days of inactivity, sign in
            again with a passkey. To add one, run <code>allgather-server login</code> on your server
            and open the link on the device you want to use.
          </p>
        </div>
      </div>
      <ErrorText>{error}</ErrorText>
      {keys.length ? (
        <ul className="list">
          {keys.map((key) => (
            <li key={key.id}>
              <div className="list-main">
                <div className="list-title">
                  <span>{key.label}</span>
                  {key.revoked_at && <span className="label-chip">Revoked</span>}
                </div>
                <div className="list-meta">
                  <span>Added {new Date(key.created_at).toLocaleDateString()}</span>
                  {!key.revoked_at && (
                    <span>Last used {new Date(key.last_used_at).toLocaleString()}</span>
                  )}
                </div>
              </div>
              {!key.revoked_at && (
                <div className="list-actions">
                  <Button
                    variant="danger"
                    disabled={busy}
                    onClick={() => {
                      if (
                        confirm(
                          `Revoke ${key.label}? Browsers signed in with this passkey will be signed out. Use another passkey or a new server login link to return.`,
                        )
                      )
                        void run(async () => {
                          await request(`/api/passkeys/${encodeURIComponent(key.id)}/revoke`, {});
                          const session = await request<{ authenticated: boolean }>("/api/session");
                          if (!session.authenticated) location.reload();
                          else await load();
                        });
                    }}
                  >
                    Revoke passkey
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      ) : (
        !busy && <p className="list-empty">No passkeys are registered.</p>
      )}
    </section>
  );
}
