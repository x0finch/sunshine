import { CopyButton } from "@sunshine/ui/components/motion/copy-button";
import { Row, Rows } from "@/components/rows";
import { approvalPasskeyValue } from "@/lib/approval-passkey";

/** A new passkey as the secret APPROVAL_PASSKEY of the engine and the signer. */
export function ApprovalValue(props: { credentialId: string; publicKeySpki: string }) {
  const value = approvalPasskeyValue({
    ...props,
    rpId: location.hostname,
    origin: location.origin,
  });
  return (
    <Rows>
      <Row label="credentialId" mono>
        {props.credentialId}
      </Row>
      <Row label="publicKeySpki" mono>
        {props.publicKeySpki}
      </Row>
      <Row label="设置到">sunshine-engine、sunshine-signer</Row>
      <Row label="APPROVAL_PASSKEY" mono>
        <span className="flex items-start justify-between gap-4">
          <span data-testid="approval-passkey">{value}</span>
          <CopyButton value={value} />
        </span>
      </Row>
    </Rows>
  );
}
