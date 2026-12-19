#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const brandingDir = path.join(repoRoot, 'cognito', 'branding');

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

const ASSET_FILES = [
	{ Category: 'FORM_LOGO', ColorMode: 'LIGHT', Extension: 'SVG', file: 'form-logo-light.svg' },
	{ Category: 'FORM_LOGO', ColorMode: 'DARK', Extension: 'SVG', file: 'form-logo-dark.svg' },
	{ Category: 'FAVICON_SVG', ColorMode: 'LIGHT', Extension: 'SVG', file: 'favicon.svg' },
	{ Category: 'FAVICON_SVG', ColorMode: 'DARK', Extension: 'SVG', file: 'favicon.svg' },
	{ Category: 'FAVICON_ICO', ColorMode: 'LIGHT', Extension: 'ICO', file: 'favicon.ico' },
	{ Category: 'FAVICON_ICO', ColorMode: 'DARK', Extension: 'ICO', file: 'favicon.ico' },
];

function parseArgs(argv) {
	const args = { diff: false, dryRun: false, region: process.env.AWS_REGION || 'us-east-1' };
	for (let i = 0; i < argv.length; i += 1) {
		const token = argv[i];
		if (token === '--env') args.env = argv[++i];
		else if (token === '--user-pool-id') args.userPoolId = argv[++i];
		else if (token === '--client-id') args.clientId = argv[++i];
		else if (token === '--region') args.region = argv[++i];
		else if (token === '--diff') args.diff = true;
		else if (token === '--dry-run') args.dryRun = true;
		else throw new Error(`Unknown argument: ${token}`);
	}
	return args;
}

function resolveTargets(args) {
	if (args.userPoolId && args.clientId) {
		return [{ name: `${args.userPoolId}/${args.clientId}`, userPoolId: args.userPoolId, clientId: args.clientId, region: args.region }];
	}
	if (args.env === 'all') {
		return Object.entries(ENV_TARGETS).map(([name, cfg]) => ({ name, ...cfg }));
	}
	if (args.env && ENV_TARGETS[args.env]) {
		return [{ name: args.env, ...ENV_TARGETS[args.env] }];
	}
	throw new Error('Specify --env dev|stage|prod|all or both --user-pool-id and --client-id');
}

function loadDesiredBranding() {
	const settings = JSON.parse(fs.readFileSync(path.join(brandingDir, 'settings.json'), 'utf8'));
	const assets = ASSET_FILES.map(({ Category, ColorMode, Extension, file }) => ({
		Category,
		ColorMode,
		Extension,
		Bytes: fs.readFileSync(path.join(brandingDir, 'assets', file)).toString('base64'),
	}));
	return { settings, assets };
}

function runAws(awsArgs, region) {
	return execFileSync('aws', [...awsArgs, '--region', region, '--output', 'json'], {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
	});
}

function canonicalize(value) {
	if (Array.isArray(value)) return value.map(canonicalize);
	if (value && typeof value === 'object') {
		return Object.fromEntries(
			Object.keys(value)
				.sort()
				.map((k) => [k, canonicalize(value[k])]),
		);
	}
	if (typeof value === 'string' && /^[0-9a-fA-F]{8}$/.test(value)) {
		return value.toLowerCase();
	}
	return value;
}

function canonicalAssets(assets = []) {
	return [...assets]
		.map((a) => ({
			Category: a.Category,
			ColorMode: a.ColorMode,
			Extension: a.Extension,
			Bytes: a.Bytes || '',
		}))
		.sort((a, b) => `${a.Category}:${a.ColorMode}:${a.Extension}`.localeCompare(`${b.Category}:${b.ColorMode}:${b.Extension}`));
}

function collectDiffs(expected, actual, prefix = '') {
	if (expected === actual) return [];
	if (typeof expected !== typeof actual || expected === null || actual === null || Array.isArray(expected) !== Array.isArray(actual)) {
		return [`${prefix || '<root>'}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`];
	}
	if (Array.isArray(expected)) {
		if (JSON.stringify(expected) !== JSON.stringify(actual)) {
			return [`${prefix}: array differs (${actual.length} vs ${expected.length} items)`];
		}
		return [];
	}
	if (typeof expected === 'object') {
		const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
		const diffs = [];
		for (const key of [...keys].sort()) {
			const nextPrefix = prefix ? `${prefix}.${key}` : key;
			diffs.push(...collectDiffs(expected[key], actual[key], nextPrefix));
		}
		return diffs;
	}
	return [`${prefix}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`];
}

function getExistingBranding(target) {
	try {
		const raw = runAws(
			[
				'cognito-idp',
				'describe-managed-login-branding-by-client',
				'--user-pool-id',
				target.userPoolId,
				'--client-id',
				target.clientId,
			],
			target.region,
		);
		return JSON.parse(raw).ManagedLoginBranding;
	} catch (error) {
		const stderr = error?.stderr?.toString?.() || '';
		if (stderr.includes('ResourceNotFoundException')) return null;
		throw new Error(`Failed to describe branding for ${target.name}: ${stderr || error.message}`);
	}
}

function applyBranding(target, existing, desired) {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cognito-branding-'));
	const tmpFile = path.join(tmpDir, 'payload.json');
	try {
		const payload = existing
			? {
					UserPoolId: target.userPoolId,
					ManagedLoginBrandingId: existing.ManagedLoginBrandingId,
					UseCognitoProvidedValues: false,
					Settings: desired.settings,
					Assets: desired.assets,
				}
			: {
					UserPoolId: target.userPoolId,
					ClientId: target.clientId,
					UseCognitoProvidedValues: false,
					Settings: desired.settings,
					Assets: desired.assets,
				};
		fs.writeFileSync(tmpFile, JSON.stringify(payload), { mode: 0o600 });
		const op = existing ? 'update-managed-login-branding' : 'create-managed-login-branding';
		const raw = runAws(['cognito-idp', op, '--cli-input-json', `file://${tmpFile}`], target.region);
		const updated = JSON.parse(raw).ManagedLoginBranding;
		return { op, brandingId: updated.ManagedLoginBrandingId };
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

function main() {
	const args = parseArgs(process.argv.slice(2));
	const targets = resolveTargets(args);
	const desired = loadDesiredBranding();
	let hasDrift = false;

	for (const target of targets) {
		const existing = getExistingBranding(target);
		if (!existing) {
			hasDrift = true;
			console.log(`[${target.name}] No ManagedLoginBranding exists yet.`);
			if (!args.diff && !args.dryRun) {
				const res = applyBranding(target, null, desired);
				console.log(`[${target.name}] Created branding ${res.brandingId}`);
			}
			continue;
		}

		const settingDiffs = collectDiffs(canonicalize(desired.settings), canonicalize(existing.Settings || {}), 'settings');
		const desiredAssets = canonicalAssets(desired.assets);
		const actualAssets = canonicalAssets(existing.Assets || []);
		const assetDiffs = [];

		const actualMap = new Map(actualAssets.map((a) => [`${a.Category}:${a.ColorMode}:${a.Extension}`, a.Bytes]));
		const desiredMap = new Map(desiredAssets.map((a) => [`${a.Category}:${a.ColorMode}:${a.Extension}`, a.Bytes]));
		for (const key of new Set([...desiredMap.keys(), ...actualMap.keys()])) {
			if (!desiredMap.has(key)) assetDiffs.push(`assets.${key}: extra in AWS`);
			else if (!actualMap.has(key)) assetDiffs.push(`assets.${key}: missing in AWS`);
			else if (desiredMap.get(key) !== actualMap.get(key)) assetDiffs.push(`assets.${key}: bytes differ`);
		}

		const allDiffs = [...settingDiffs, ...assetDiffs];
		if (allDiffs.length === 0) {
			console.log(`[${target.name}] In sync (${existing.ManagedLoginBrandingId})`);
			continue;
		}

		hasDrift = true;
		console.log(`[${target.name}] ${allDiffs.length} difference(s) (${existing.ManagedLoginBrandingId}):`);
		for (const line of allDiffs.slice(0, 30)) console.log(`  - ${line}`);
		if (allDiffs.length > 30) console.log(`  ... and ${allDiffs.length - 30} more`);

		if (!args.diff && !args.dryRun) {
			const res = applyBranding(target, existing, desired);
			console.log(`[${target.name}] Updated branding ${res.brandingId}`);
		}
	}

	if (args.diff && hasDrift) {
		process.exitCode = 1;
	}
}

main();
