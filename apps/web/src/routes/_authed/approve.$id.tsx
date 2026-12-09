import { Button } from "@sunshine/ui/components/motion/button";
import { startAuthentication } from "@simplewebauthn/browser";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Row, Rows, Title } from "@/components/rows";
import { SignerLine } from "@/components/signer-line";
import { compare, type Comparison } from "@/lib/compare";
import { describe } from "@/lib/describe";
import { errorText } from "@/lib/error-text";
import { hexToBase64Url } from "@/lib/item-hash";
import { getPending, submitApproval } from "@/lib/server/console-fns";

export const Route = createFileRoute("/_authed/approve/$id")({
  loader: ({ params }) => getPending({ data: params.id }),
  head: () => ({ meta: [{ title: "审批订单 · Sunshine" }] }),
  component: Approve,
});

// As the signer's digest writes it: `2026-12-09 09:10:00 UTC`.
const utc = (iso: string) =>
  iso.endsWith("Z") ? `${iso.replace("T", " ").slice(0, -1)} UTC` : iso;

function Approve() {
  const item = Route.useLoaderData();
  const { id } = Route.useParams();
  const navigate = useNavigate();
  // Kept with the id it was computed for, so a result for another item is never shown.
  const [result, setResult] = useState<{ id: string; c: Comparison | null } | null>(null);
  // undefined while the hash is computed, null when it does not match.
  const comparison = result?.id === id ? result.c : undefined;
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    if (item)
      void compare(item.body, id)
        .then((c) => setResult({ id, c: item.id === id ? c : null }))
        .catch(() => setResult({ id, c: null }));
  }, [item, id]);

  if (!item) return <p className="text-muted-foreground">该订单已不在待审批中</p>;

  const approve = async () => {
    if (!comparison) return;
    setStatus(null);
    try {
      const r = await startAuthentication({
        optionsJSON: {
          challenge: hexToBase64Url(comparison.hash),
          rpId: location.hostname,
          userVerification: "required",
          timeout: 60_000,
        },
      });
      await submitApproval({
        data: {
          item: comparison.hash,
          assertion: {
            credentialId: r.id,
            authenticatorData: r.response.authenticatorData,
            clientDataJson: r.response.clientDataJSON,
            signature: r.response.signature,
          },
        },
      });
      await navigate({ to: "/" });
    } catch (e) {
      setStatus(errorText(e));
    }
  };

  const body = item.body as { expires_at: string; env: string; subaccount: string };
  return (
    <>
      {comparison && (
        <SignerLine
          line={comparison.line}
          rows={comparison.parent === null ? undefined : [["原单", comparison.parent]]}
        />
      )}
      <Title as="h1">{describe(item.body)}</Title>
      <Rows>
        <Row label="环境">{body.env}</Row>
        <Row label="子账户">{body.subaccount}</Row>
        <Row label="有效至">{utc(body.expires_at)}</Row>
        <Row label="哈希" mono>
          {id}
        </Row>
      </Rows>
      {comparison === null ? (
        <p className="text-sm text-destructive">订单内容与其哈希不符，不可批准。</p>
      ) : (
        <Button onClick={() => void approve()} disabled={!comparison}>
          用通行密钥批准
        </Button>
      )}
      {status && <p className="text-sm text-destructive">{status}</p>}
    </>
  );
}
