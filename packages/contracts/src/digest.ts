import { sha256Digest } from "./canonical.js";
import type { EvidenceBundle, TaskContract } from "./schemas.js";

export function freezeContract(contract: Omit<TaskContract, "frozenDigest">): TaskContract {
  return { ...contract, frozenDigest: sha256Digest(contract) };
}

export function verifyContractDigest(contract: TaskContract): boolean {
  const { frozenDigest, ...body } = contract;
  return frozenDigest === sha256Digest(body);
}

export function sealEvidenceBundle(bundle: Omit<EvidenceBundle, "digest">): EvidenceBundle {
  return { ...bundle, digest: sha256Digest(bundle) };
}

export function verifyEvidenceDigest(bundle: EvidenceBundle): boolean {
  const { digest, ...body } = bundle;
  return digest === sha256Digest(body);
}
