import { Button } from "@sunshine/ui/components/motion/button";
import { CopyButton } from "@sunshine/ui/components/motion/copy-button";
import { startRegistration } from "@simplewebauthn/browser";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { Row, Rows, Title } from "@/components/rows";
import { approvalPasskeyValue, passkeyState, reportText } from "@/lib/approval-passkey";
import { errorText } from "@/lib/error-text";
import { getApprovalPasskeys } from "@/lib/server/console-fns";

export const Route = createFileRoute("/_authed/passkey")({
  head: () => ({ meta: [{ title: "通行密钥 · Sunshine" }] }),
  // Display only: when it cannot be read, a passkey can still be created.
  loader: () => getApprovalPasskeys().catch(() => ({ engine: null, signer: null })),
  component: Passkey,
});

const random = () => {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
};

// Shows which approval passkey the engine and the signer say they were deployed with, and
// creates a new one with the APPROVAL_PASSKEY value for both. Nothing here registers it
// anywhere, so this page cannot change who may approve: a human sets that value.
function Passkey() {
  const reported = Route.useLoaderData();
  const [result, setResult] = useState<{ credentialId: string; publicKey: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const create = async () => {
    setError(null);
    try {
      const r = await startRegistration({
        optionsJSON: {
          challenge: random(),
          rp: { id: location.hostname, name: "Sunshine approvals" },
          user: { id: random(), name: "approver", displayName: "Approver" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          authenticatorSelection: { residentKey: "required", userVerification: "required" },
          attestation: "none",
        },
      });
      if (!r.response.publicKey) throw new Error("此浏览器未返回公钥");
      setResult({ credentialId: r.id, publicKey: r.response.publicKey });
    } catch (e) {
      setError(errorText(e));
    }
  };
  const value =
    result &&
    approvalPasskeyValue({
      credentialId: result.credentialId,
      publicKeySpki: result.publicKey,
      rpId: location.hostname,
      origin: location.origin,
    });
  return (
    <div className="flex flex-col gap-12">
      <section className="flex flex-col gap-6">
        <Title as="h1" state={passkeyState(reported.engine, reported.signer)}>
          审批通行密钥
        </Title>
        <Rows>
          <Row label="引擎" mono>
            {reportText(reported.engine)}
          </Row>
          <Row label="签名机" mono>
            {reportText(reported.signer)}
          </Row>
        </Rows>
      </section>
      <section className="flex flex-col gap-6">
        <Title state={result ? "仅显示一次" : undefined}>新建</Title>
        {!result && (
          <div>
            <Button onClick={() => void create()}>创建通行密钥</Button>
          </div>
        )}
        {result && value && (
          <>
            <Rows>
              <Row label="credentialId" mono>
                {result.credentialId}
              </Row>
              <Row label="publicKeySpki" mono>
                {result.publicKey}
              </Row>
            </Rows>
            <div className="flex items-start justify-between gap-4">
              <p className="font-mono text-sm break-all" data-testid="approval-passkey">
                {value}
              </p>
              <CopyButton value={value} />
            </div>
          </>
        )}
        {error && <p className="text-sm text-destructive">{error}</p>}
      </section>
    </div>
  );
}
