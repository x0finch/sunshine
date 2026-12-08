import { Button } from "@sunshine/ui/components/motion/button";
import { startAuthentication } from "@simplewebauthn/browser";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { describe } from "@/lib/describe";
import { hexToBase64Url, itemHash } from "@/lib/item-hash";
import { getPending, submitApproval } from "@/lib/server/engine";

export const Route = createFileRoute("/_authed/approve/$id")({
  loader: ({ params }) => getPending({ data: params.id }),
  component: Approve,
});

function Approve() {
  const item = Route.useLoaderData();
  const { id } = Route.useParams();
  const navigate = useNavigate();
  const [matches, setMatches] = useState<boolean | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    if (item) void itemHash(item.body).then((h) => setMatches(h === id && item.id === id));
  }, [item, id]);

  if (!item) return <p className="text-muted-foreground">This item is no longer waiting.</p>;

  const approve = async () => {
    setStatus(null);
    try {
      const r = await startAuthentication({
        optionsJSON: {
          challenge: hexToBase64Url(id),
          rpId: location.hostname,
          userVerification: "required",
          timeout: 60_000,
        },
      });
      await submitApproval({
        data: {
          item: id,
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
      setStatus(e instanceof Error ? e.message : "Failed");
    }
  };

  const body = item.body as { expires_at: string; env: string; subaccount: string };
  return (
    <>
      <h1 className="text-[18px] font-semibold">{describe(item.body)}</h1>
      <dl className="grid grid-cols-[max-content_1fr] gap-x-8 gap-y-3 text-sm">
        <dt className="text-muted-foreground">Environment</dt>
        <dd>{body.env}</dd>
        <dt className="text-muted-foreground">Subaccount</dt>
        <dd>{body.subaccount}</dd>
        <dt className="text-muted-foreground">Expires</dt>
        <dd>{body.expires_at}</dd>
        <dt className="text-muted-foreground">Hash</dt>
        <dd className="font-mono text-xs break-all">{id}</dd>
      </dl>
      {matches === false ? (
        <p className="text-sm text-destructive">
          The content does not match its hash. Do not approve.
        </p>
      ) : (
        <Button onClick={() => void approve()} disabled={matches !== true}>
          Approve with passkey
        </Button>
      )}
      {status && <p className="text-sm text-destructive">{status}</p>}
    </>
  );
}
