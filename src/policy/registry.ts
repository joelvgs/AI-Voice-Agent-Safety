import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { stableStringify } from '../domain/canonical.ts';
import { NotFoundError, ValidationError } from '../domain/errors.ts';
import type { PolicyPack, PolicyRule } from '../domain/types.ts';

export function computePolicyHash(pack: Omit<PolicyPack, 'policy_hash'>): string {
  const canonical = stableStringify({
    policy_id: pack.policy_id,
    version: pack.version,
    rules: pack.rules,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

export class PolicyRegistry {
  private readonly policies = new Map<string, PolicyPack>();

  loadFromDirectory(dirPath: string): PolicyPack[] {
    if (!fs.existsSync(dirPath)) {
      throw new NotFoundError(`Policy directory not found: ${dirPath}`);
    }
    const files = fs
      .readdirSync(dirPath)
      .filter((f) => f.endsWith('.json'))
      .sort();

    const loaded: PolicyPack[] = [];
    for (const file of files) {
      const fullPath = path.join(dirPath, file);
      const raw = fs.readFileSync(fullPath, 'utf8');
      const parsed = JSON.parse(raw) as Omit<PolicyPack, 'policy_hash'>;
      const pack = this.register(parsed);
      loaded.push(pack);
    }
    return loaded;
  }

  register(input: Omit<PolicyPack, 'policy_hash'>): PolicyPack {
    if (!input.policy_id || !input.version || !Array.isArray(input.rules)) {
      throw new ValidationError('Invalid policy pack structure.');
    }
    const seenRuleIds = new Set<string>();
    for (const rule of input.rules) {
      if (!rule || typeof rule.rule_id !== 'string' || rule.rule_id.trim().length === 0) {
        throw new ValidationError('Every policy rule must have a non-empty rule_id.');
      }
      if (seenRuleIds.has(rule.rule_id)) {
        throw new ValidationError(
          `Duplicate rule_id '${rule.rule_id}' in policy pack ${input.policy_id}@${input.version}.`
        );
      }
      seenRuleIds.add(rule.rule_id);
    }
    const pack: PolicyPack = {
      ...input,
      policy_hash: computePolicyHash(input),
    };
    const key = `${pack.policy_id}@${pack.version}`;
    this.policies.set(key, pack);
    return pack;
  }

  resolve(policyId = 'banking_voice', policyVersion?: string): PolicyPack {
    if (policyVersion !== undefined) {
      const key = `${policyId}@${policyVersion}`;
      const pack = this.policies.get(key);
      if (!pack) {
        throw new NotFoundError(`Policy ${key} not found in registry.`);
      }
      if (!pack.enabled) {
        throw new ValidationError(`Policy ${key} is disabled.`);
      }
      return pack;
    }

    const candidates = Array.from(this.policies.values()).filter((p) => p.policy_id === policyId);
    if (candidates.length === 0) {
      throw new NotFoundError(`No policy found for policy_id=${policyId}`);
    }

    const enabledCandidates = candidates.filter((p) => p.enabled);
    if (enabledCandidates.length === 0) {
      throw new ValidationError(`All policies for policy_id=${policyId} are disabled.`);
    }

    let latest = enabledCandidates[0]!;
    for (let i = 1; i < enabledCandidates.length; i++) {
      const candidate = enabledCandidates[i]!;
      if (compareSemver(candidate.version, latest.version) > 0) {
        latest = candidate;
      }
    }
    return latest;
  }

  listAll(): PolicyPack[] {
    return Array.from(this.policies.values()).sort((a, b) =>
      `${a.policy_id}@${a.version}`.localeCompare(`${b.policy_id}@${b.version}`)
    );
  }

  setRuleEnabled(policyId: string, version: string, ruleId: string, enabled: boolean): PolicyPack {
    const key = `${policyId}@${version}`;
    const pack = this.policies.get(key);
    if (!pack) {
      throw new NotFoundError(`Policy ${key} not found.`);
    }
    const rule = pack.rules.find((r) => r.rule_id === ruleId);
    if (!rule) {
      throw new NotFoundError(`Rule ${ruleId} not found in ${key}.`);
    }
    const updatedRules: PolicyRule[] = pack.rules.map((r) =>
      r.rule_id === ruleId ? { ...r, enabled } : r
    );
    const updatedPack: PolicyPack = {
      ...pack,
      rules: updatedRules,
      policy_hash: computePolicyHash({ ...pack, rules: updatedRules }),
    };
    this.policies.set(key, updatedPack);
    return updatedPack;
  }
}

function parseSemver(version: string): {
  core: [number, number, number];
  prerelease: string | null;
} {
  const withoutBuild = version.split('+')[0] ?? version;
  const dashIdx = withoutBuild.indexOf('-');
  const coreStr = dashIdx === -1 ? withoutBuild : withoutBuild.slice(0, dashIdx);
  const prerelease = dashIdx === -1 ? null : withoutBuild.slice(dashIdx + 1);
  const parts = coreStr.split('.').map((n) => Number.parseInt(n, 10) || 0);
  return {
    core: [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0],
    prerelease,
  };
}

function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i++) {
    const da = pa.core[i] ?? 0;
    const db = pb.core[i] ?? 0;
    if (da !== db) return da - db;
  }
  if (pa.prerelease === null && pb.prerelease === null) return 0;
  if (pa.prerelease === null) return 1;
  if (pb.prerelease === null) return -1;

  const idsA = pa.prerelease.split('.');
  const idsB = pb.prerelease.split('.');
  const len = Math.max(idsA.length, idsB.length);
  for (let i = 0; i < len; i++) {
    const ia = idsA[i];
    const ib = idsB[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (ia === ib) continue;
    const na = /^\d+$/.test(ia);
    const nb = /^\d+$/.test(ib);
    if (na && nb) return Number(ia) - Number(ib);
    if (na) return -1;
    if (nb) return 1;
    return ia.localeCompare(ib);
  }
  return 0;
}
