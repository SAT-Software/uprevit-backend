#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const snapshotDir = path.join(repoRoot, 'tmp', 'cognito-client-snapshots');

const ENV_TARGETS = {
	dev: {
		userPoolId: 'us-east-1_mpuQjaoL2',
		clientId: '7vvr577cmdnbbo1qjv8e0m40nd',
		region: 'us-east-1',
	},
	stage: {
		userPoolId: 'us-east-1_jlSieeaKH',
		clientId: '4hga5ki6hclv8mi004oei3tkk5',
		region: 'us-east-1',
	},
	prod: {
		userPoolId: 'us-east-1_BJXuiSbD9',
		clientId: '39no342jtre9m9u6rqanhmq502',
		region: 'us-east-1',
	},
};

const UPDATE_CLIENT_KEYS = [
	'UserPoolId',
	'ClientId',
	'ClientName',
	'RefreshTokenValidity',
	'AccessTokenValidity',
	'IdTokenValidity',
	'TokenValidityUnits',
	'ReadAttributes',
	'WriteAttributes',
	'ExplicitAuthFlows',
	'SupportedIdentityProviders',
	'CallbackURLs',
	'LogoutURLs',
	'DefaultRedirectURI',
	'AllowedOAuthFlows',
	'AllowedOAuthScopes',
	'AllowedOAuthFlowsUserPoolClient',
	'AnalyticsConfiguration',
	'PreventUserExistenceErrors',
	'EnableTokenRevocation',
	'EnablePropagateAdditionalUserContextData',
	'AuthSessionValidity',
	'RefreshTokenRotation',
];

const WRITE_ATTRIBUTES = ['name'];

const STANDARD_TOKEN_VALIDITY = {
	RefreshTokenValidity: 5,
	AccessTokenValidity: 60,
	IdTokenValidity: 60,
	TokenValidityUnits: {
		AccessToken: 'minutes',
		IdToken: 'minutes',
		RefreshToken: 'days',
	},
};

function parseArgs(argv) {
	const args = {
		apply: false,
		graceSeconds: 60,
		alignLifetimes: true,
		region: process.env.AWS_REGION || 'us-east-1',
		profile: process.env.AWS_PROFILE || undefined,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const token = argv[i];
		if (token === '--env') args.env = argv[++i];
		else if (token === '--user-pool-id') args.userPoolId = argv[++i];
		else if (token === '--client-id') args.clientId = argv[++i];
		else if (token === '--region') args.region = argv[++i];
		else if (token === '--profile') args.profile = argv[++i];
		else if (token === '--apply') args.apply = true;
		else if (token === '--dry-run') args.apply = false;
		else if (token === '--restore') args.restore = argv[++i];
		else if (token === '--grace-seconds') args.graceSeconds = Number(argv[++i]);
		else if (token === '--access-token-minutes') args.accessTokenMinutes = Number(argv[++i]);
		else if (token === '--keep-lifetimes') args.alignLifetimes = false;
		else throw new Error(`Unknown argument: ${token}`);
	}

	if (!Number.isInteger(args.graceSeconds) || args.graceSeconds < 0 || args.graceSeconds > 60) {
		throw new Error('--grace-seconds must be an integer between 0 and 60');
	}
	if (args.accessTokenMinutes !== undefined) {
		if (!Number.isInteger(args.accessTokenMinutes) || args.accessTokenMinutes < 5 || args.accessTokenMinutes > 1440) {
			throw new Error('--access-token-minutes must be an integer between 5 and 1440');
		}
	}
	return args;
}

function resolveTarget(args) {
	if (args.userPoolId && args.clientId) {
		return { name: `${args.userPoolId}/${args.clientId}`, userPoolId: args.userPoolId, clientId: args.clientId, region: args.region };
	}
	if (args.env && ENV_TARGETS[args.env]) {
		return { name: args.env, ...ENV_TARGETS[args.env] };
	}
	throw new Error('Specify --env dev|stage|prod or both --user-pool-id and --client-id');
}

function runAws(awsArgs, region, profile) {
	const fullArgs = [...awsArgs, '--region', region, '--output', 'json'];
	if (profile) fullArgs.push('--profile', profile);
	return execFileSync('aws', fullArgs, {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
	});
}

function describeClient(target, profile) {
	const raw = runAws(
		['cognito-idp', 'describe-user-pool-client', '--user-pool-id', target.userPoolId, '--client-id', target.clientId],
		target.region,
		profile,
	);
	return JSON.parse(raw).UserPoolClient;
}

function pickUpdateFields(client) {
	const payload = {};
	for (const key of UPDATE_CLIENT_KEYS) {
		if (client[key] !== undefined) {
			payload[key] = structuredClone(client[key]);
		}
	}
	return payload;
}

function buildDesiredPayload(current, args) {
	const next = pickUpdateFields(current);
	next.WriteAttributes = [...WRITE_ATTRIBUTES];
	next.ExplicitAuthFlows = (next.ExplicitAuthFlows || []).filter((flow) => flow !== 'ALLOW_REFRESH_TOKEN_AUTH');
	next.RefreshTokenRotation = {
		Feature: 'ENABLED',
		RetryGracePeriodSeconds: args.graceSeconds,
	};
	if (args.alignLifetimes) {
		next.RefreshTokenValidity = STANDARD_TOKEN_VALIDITY.RefreshTokenValidity;
		next.AccessTokenValidity = STANDARD_TOKEN_VALIDITY.AccessTokenValidity;
		next.IdTokenValidity = STANDARD_TOKEN_VALIDITY.IdTokenValidity;
		next.TokenValidityUnits = { ...STANDARD_TOKEN_VALIDITY.TokenValidityUnits };
	}
	if (args.accessTokenMinutes !== undefined) {
		next.AccessTokenValidity = args.accessTokenMinutes;
		next.TokenValidityUnits = {
			...(next.TokenValidityUnits || STANDARD_TOKEN_VALIDITY.TokenValidityUnits),
			AccessToken: 'minutes',
		};
	}
	return next;
}

function buildRestorePayload(snapshotFile, target) {
	const raw = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
	const client = raw.UserPoolClient || raw;
	if (client.UserPoolId !== target.userPoolId || client.ClientId !== target.clientId) {
		throw new Error(
			`Snapshot target (${client.UserPoolId}/${client.ClientId}) does not match requested target (${target.userPoolId}/${target.clientId})`,
		);
	}
	const next = pickUpdateFields(client);
	if (!next.RefreshTokenRotation) {
		next.RefreshTokenRotation = { Feature: 'DISABLED' };
	}
	return next;
}

function collectDiffs(current, desired) {
	const keys = new Set([...Object.keys(current), ...Object.keys(desired)]);
	const diffs = [];
	for (const key of [...keys].sort()) {
		const before = JSON.stringify(current[key]);
		const after = JSON.stringify(desired[key]);
		if (before !== after) {
			diffs.push(`${key}: ${before ?? 'undefined'} -> ${after ?? 'undefined'}`);
		}
	}
	return diffs;
}

function writeSnapshot(targetName, client) {
	fs.mkdirSync(snapshotDir, { recursive: true });
	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	const safeTargetName = targetName.replace(/[^a-zA-Z0-9._-]+/g, '-');
	const filePath = path.join(snapshotDir, `${safeTargetName}-${stamp}.json`);
	fs.writeFileSync(filePath, `${JSON.stringify({ UserPoolClient: client }, null, 2)}\n`, { mode: 0o600 });
	return filePath;
}

function applyUpdate(payload, target, profile) {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cognito-rotation-'));
	const tmpFile = path.join(tmpDir, 'payload.json');
	try {
		fs.writeFileSync(tmpFile, JSON.stringify(payload), { mode: 0o600 });
		const raw = runAws(
			['cognito-idp', 'update-user-pool-client', '--cli-input-json', `file://${tmpFile}`],
			target.region,
			profile,
		);
		return JSON.parse(raw).UserPoolClient;
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

function main() {
	const args = parseArgs(process.argv.slice(2));
	const target = resolveTarget(args);
	const current = describeClient(target, args.profile);
	const currentNormalized = pickUpdateFields(current);
	const desired = args.restore ? buildRestorePayload(args.restore, target) : buildDesiredPayload(current, args);
	const diffs = collectDiffs(currentNormalized, desired);

	if (diffs.length === 0) {
		console.log(`[${target.name}] In sync (${target.clientId})`);
		return;
	}

	console.log(`[${target.name}] ${diffs.length} change(s) (${target.clientId}):`);
	for (const line of diffs) {
		console.log(`  - ${line}`);
	}

	if (!args.apply) {
		console.log(`[${target.name}] Dry run only. Re-run with --apply to update Cognito.`);
		return;
	}

	const snapshotPath = writeSnapshot(target.name, current);
	console.log(`[${target.name}] Saved pre-update snapshot to ${snapshotPath}`);
	const updated = applyUpdate(desired, target, args.profile);
	console.log(
		`[${target.name}] Updated client ${updated.ClientId} (RefreshTokenRotation=${JSON.stringify(updated.RefreshTokenRotation || null)})`,
	);
}

main();
