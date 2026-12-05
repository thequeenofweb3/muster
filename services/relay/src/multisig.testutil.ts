/** Test helper: an unsigned authorization entry like the one a recording-mode simulation returns. */
import { Address, xdr } from "@stellar/stellar-sdk";

export function unsignedEntry(
  authority: string,
  contractId: string,
  method: string,
  args: xdr.ScVal[],
  nonce: bigint,
): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(authority).toScAddress(),
        nonce,
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: Address.fromString(contractId).toScAddress(),
          functionName: method,
          args,
        }),
      ),
      subInvocations: [],
    }),
  });
}
