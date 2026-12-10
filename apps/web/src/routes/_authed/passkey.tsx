import { Button } from "@sunshine/ui/components/motion/button";
import { startRegistration } from "@simplewebauthn/browser";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { Code } from "@/components/code";
import { Row, Rows, Title } from "@/components/rows";
import { approvalPasskeyCommands } from "@/lib/approval-passkey";
import { errorText } from "@/lib/error-text";

export const Route = createFileRoute("/_authed/passkey")({
  head: () => ({ meta: [{ title: "通行密钥 · Sunshine" }] }),
  component: Passkey,
});

const random = () => {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
};

// Creates the approval passkey and prints the commands that give it to the engine and the
// signer. Nothing here registers it anywhere, so this page cannot change who may approve:
// a human runs those commands.
function Passkey() {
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
  return (
    <>
      <Title as="h1">审批用的通行密钥 (Passkey)</Title>
      <Button onClick={() => void create()}>创建通行密钥</Button>
      {result && (
        <Rows>
          <Row label="credentialId" mono>
            {result.credentialId}
          </Row>
          <Row label="publicKeySpki" mono>
            {result.publicKey}
          </Row>
        </Rows>
      )}
      {result && (
        <>
          <p className="text-sm">
            在电脑终端里执行下面两条命令，把它交给引擎和签名机（每条会让对应应用重启一次）。这个页面一刷新就不再显示，请现在复制。
          </p>
          <Code
            name="设置审批通行密钥"
            path="commands.sh"
            text={approvalPasskeyCommands({
              credentialId: result.credentialId,
              publicKeySpki: result.publicKey,
              rpId: location.hostname,
              origin: location.origin,
            })}
          />
        </>
      )}
      {error && <p className="text-sm text-destructive">{error}</p>}
    </>
  );
}
