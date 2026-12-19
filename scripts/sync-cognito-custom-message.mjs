#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const sourceFile = path.join(repoRoot, 'cognito', 'custom-message', 'index.mjs');

const ENV_TARGETS = {
	dev: {
		functionName: 'uprevit-cognito-custom-message-dev',
		appBaseUrl: 'https://dev-app.uprevit.com',
		region: 'us-east-1',
	},
	stage: {
		functionName: 'uprevit-cognito-custom-message-demo',
		appBaseUrl: 'https://demo-app.uprevit.com',
		region: 'us-east-1',
	},
	prod: {
		functionName: 'uprevit-cognito-custom-message-prod',
		appBaseUrl: 'https://app.uprevit.com',
		region: 'us-east-1',
	},
};

function parseArgs(argv) {
	const args = { dryRun: false, region: process.env.AWS_REGION || 'us-east-1' };
	for (let i = 0; i < argv.length; i += 1) {
		const token = argv[i];
		if (token === '--env') args.env = argv[++i];
		else if (token === '--user-pool-id') args.userPoolId = argv[++i];
		else if (token === '--function-name') args.functionName = argv[++i];
		else if (token === '--app-base-url') args.appBaseUrl = argv[++i];
		else if (token === '--region') args.region = argv[++i];
		else if (token === '--dry-run') args.dryRun = true;
		else throw new Error(`Unknown argument: ${token}`);
	}
	return args;
}

function runAws(awsArgs, region) {
	return execFileSync('aws', [...awsArgs, '--region', region, '--output', 'json'], {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
	});
}

function parseLambdaTarget(value) {
	const arnMatch = value.match(/^arn:aws[^:]*:lambda:[^:]+:[^:]+:function:([^:]+)(?::([^:]+))?$/);
	if (arnMatch) {
		return { functionName: arnMatch[1], qualifier: arnMatch[2] || null };
	}
	const colonIndex = value.indexOf(':');
	if (colonIndex !== -1) {
		return { functionName: value.slice(0, colonIndex), qualifier: value.slice(colonIndex + 1) || null };
	}
	return { functionName: value, qualifier: null };
}

function resolveFunctionFromPool(userPoolId, region) {
	const pool = JSON.parse(runAws(['cognito-idp', 'describe-user-pool', '--user-pool-id', userPoolId], region)).UserPool;
	const arn = pool?.LambdaConfig?.CustomMessage;
	if (!arn) {
		throw new Error(`No CustomMessage Lambda trigger configured on user pool ${userPoolId}`);
	}
	return parseLambdaTarget(arn);
}

function resolveTargets(args) {
	if (args.functionName) {
		const { functionName, qualifier } = parseLambdaTarget(args.functionName);
		return [
			{
				name: qualifier ? `${functionName}:${qualifier}` : functionName,
				functionName,
				qualifier,
				appBaseUrl: args.appBaseUrl || '',
				region: args.region,
			},
		];
	}
	if (args.userPoolId) {
		const { functionName, qualifier } = resolveFunctionFromPool(args.userPoolId, args.region);
		const label = qualifier ? `${functionName}:${qualifier}` : functionName;
		return [
			{
				name: `${args.userPoolId} (${label})`,
				functionName,
				qualifier,
				appBaseUrl: args.appBaseUrl || '',
				region: args.region,
			},
		];
	}
	if (args.env === 'all') {
		return Object.entries(ENV_TARGETS).map(([name, cfg]) => ({ name, qualifier: null, ...cfg }));
	}
	if (args.env && ENV_TARGETS[args.env]) {
		return [{ name: args.env, qualifier: null, ...ENV_TARGETS[args.env] }];
	}
	throw new Error('Specify --env dev|stage|prod|all, --user-pool-id <id>, or --function-name <name>');
}

function buildDeterministicZip() {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cognito-custom-message-'));
	const zipFile = path.join(tmpDir, 'function.zip');
	execFileSync(
		'python3',
		[
			'-c',
			[
				'import sys, zipfile',
				'src, dst = sys.argv[1], sys.argv[2]',
				'with open(src, "rb") as f: data = f.read()',
				'zi = zipfile.ZipInfo("index.mjs", date_time=(2026, 1, 1, 0, 0, 0))',
				'zi.compress_type = zipfile.ZIP_DEFLATED',
				'zi.external_attr = 0o644 << 16',
				'with zipfile.ZipFile(dst, "w") as zf: zf.writestr(zi, data)',
			].join('\n'),
			sourceFile,
			zipFile,
		],
		{ stdio: ['ignore', 'ignore', 'inherit'] },
	);
	const sha256 = crypto.createHash('sha256').update(fs.readFileSync(zipFile)).digest('base64');
	return { tmpDir, zipFile, sha256 };
}

function waitUntilUpdated(functionName, region) {
	execFileSync('aws', ['lambda', 'wait', 'function-updated', '--function-name', functionName, '--region', region], {
		stdio: 'ignore',
	});
}

function main() {
	const args = parseArgs(process.argv.slice(2));
	const targets = resolveTargets(args);
	const { tmpDir, zipFile, sha256 } = buildDeterministicZip();

	try {
		for (const target of targets) {
			const qualifier = target.qualifier && target.qualifier !== '$LATEST' ? target.qualifier : null;
			if (qualifier && /^\d+$/.test(qualifier)) {
				throw new Error(
					`[${target.name}] Trigger points to immutable Lambda version ${target.functionName}:${qualifier}; update the trigger to $LATEST or an alias.`,
				);
			}

			const activeCfgArgs = ['lambda', 'get-function-configuration', '--function-name', target.functionName];
			if (qualifier) activeCfgArgs.push('--qualifier', qualifier);
			const activeCfg = JSON.parse(runAws(activeCfgArgs, target.region));
			const activeEnv = activeCfg.Environment?.Variables || {};
			const activeCodeDiffers = activeCfg.CodeSha256 !== sha256;
			const activeEnvDiffers = Boolean(target.appBaseUrl) && activeEnv.APP_BASE_URL !== target.appBaseUrl;

			if (!activeCodeDiffers && !activeEnvDiffers) {
				console.log(`[${target.name}] In sync (${qualifier ? `${target.functionName}:${qualifier}` : target.functionName})`);
				continue;
			}

			if (args.dryRun) {
				console.log(
					`[${target.name}] Would update ${qualifier ? `${target.functionName}:${qualifier}` : target.functionName} (code=${activeCodeDiffers}, appBaseUrl=${activeEnvDiffers ? target.appBaseUrl : 'unchanged'})`,
				);
				continue;
			}

			const latestCfg = qualifier
				? JSON.parse(runAws(['lambda', 'get-function-configuration', '--function-name', target.functionName], target.region))
				: activeCfg;
			const latestEnv = latestCfg.Environment?.Variables || {};
			const latestCodeNeedsUpdate = latestCfg.CodeSha256 !== sha256;
			const latestEnvNeedsUpdate = Boolean(target.appBaseUrl) && latestEnv.APP_BASE_URL !== target.appBaseUrl;

			if (latestCodeNeedsUpdate) {
				runAws(['lambda', 'update-function-code', '--function-name', target.functionName, '--zip-file', `fileb://${zipFile}`], target.region);
				waitUntilUpdated(target.functionName, target.region);
			}

			if (latestEnvNeedsUpdate) {
				const desiredEnv = { ...latestEnv, APP_BASE_URL: target.appBaseUrl };
				runAws(
					[
						'lambda',
						'update-function-configuration',
						'--function-name',
						target.functionName,
						'--environment',
						JSON.stringify({ Variables: desiredEnv }),
					],
					target.region,
				);
				waitUntilUpdated(target.functionName, target.region);
			}

			if (qualifier) {
				const published = JSON.parse(runAws(['lambda', 'publish-version', '--function-name', target.functionName], target.region));
				runAws(
					[
						'lambda',
						'update-alias',
						'--function-name',
						target.functionName,
						'--name',
						qualifier,
						'--function-version',
						published.Version,
					],
					target.region,
				);
				console.log(
					`[${target.name}] Updated ${target.functionName}:${qualifier} -> v${published.Version} (code=${activeCodeDiffers}, appBaseUrl=${activeEnvDiffers ? target.appBaseUrl : 'unchanged'})`,
				);
				continue;
			}

			console.log(
				`[${target.name}] Updated ${target.functionName} (code=${activeCodeDiffers}, appBaseUrl=${activeEnvDiffers ? target.appBaseUrl : 'unchanged'})`,
			);
		}
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

main();
