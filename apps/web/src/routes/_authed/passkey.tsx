import { createFileRoute, isRedirect } from "@tanstack/react-router";
import { Badge, type Tone } from "@/components/badge";
import { PageHead } from "@/components/page";
import { Row, Rows } from "@/components/rows";
import { passkeyState, reportText } from "@/lib/approval-passkey";
import { getApprovalPasskeys } from "@/lib/server/console-fns";
import { head } from "@/lib/titles";

export const Route = createFileRoute("/_authed/passkey")({
  head,
  // Display only: when it cannot be read, the page says it does not know. An ended session
  // still goes to sign-in.
  loader: () =>
    getApprovalPasskeys().catch((e: unknown) => {
      if (isRedirect(e)) throw e;
      return { engine: null, signer: null };
    }),
  component: Passkey,
});

const TONE: Record<string, Tone> = {
  已设置: "success",
  不一致: "danger",
  未设置: "warning",
  未知: "neutral",
};

// Which approval passkey the engine and the signer say they were deployed with. The value is
// offered once, when the console is set up (login.tsx); this page changes nothing.
function Passkey() {
  const reported = Route.useLoaderData();
  const state = passkeyState(reported.engine, reported.signer);
  return (
    <>
      <PageHead title="审批通行密钥" action={<Badge tone={TONE[state]}>{state}</Badge>} />
      <Rows>
        <Row label="引擎" mono>
          {reportText(reported.engine)}
        </Row>
        <Row label="签名机" mono>
          {reportText(reported.signer)}
        </Row>
      </Rows>
    </>
  );
}
