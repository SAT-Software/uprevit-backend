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

function resolveFunctionFromPool(userPoolId, region) {
	const pool = JSON.parse(runAws(['cognito-idp', 'describe-user-pool', '--user-pool-id', userPoolId], region)).UserPool;
	const arn = pool?.LambdaConfig?.CustomMessage;
	if (!arn) {
		throw new Error(`No CustomMessage Lambda trigger configured on user pool ${userPoolId}`);
	}
	const parts = arn.split(':');
	return parts[parts.length - 1];
}

function resolveTargets(args) {
	if (args.functionName) {
		return [
			{
				name: args.functionName,
				functionName: args.functionName,
				appBaseUrl: args.appBaseUrl || '',
				region: args.region,
			},
		];
	}
	if (args.userPoolId) {
		const functionName = resolveFunctionFromPool(args.userPoolId, args.region);
		return [
			{
				name: `${args.userPoolId} (${functionName})`,
				functionName,
				appBaseUrl: args.appBaseUrl || '',
				region: args.region,
			},
		];
	}
	if (args.env === 'all') {
		return Object.entries(ENV_TARGETS).map(([name, cfg]) => ({ name, ...cfg }));
	}
	if (args.env && ENV_TARGETS[args.env]) {
		return [{ name: args.env, ...ENV_TARGETS[args.env] }];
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
		{ stdio: 'ignore' },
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
			const cfg = JSON.parse(runAws(['lambda', 'get-function-configuration', '--function-name', target.functionName], target.region));
			const currentEnv = cfg.Environment?.Variables || {};
			const codeNeedsUpdate = cfg.CodeSha256 !== sha256;
			const envNeedsUpdate = Boolean(target.appBaseUrl) && currentEnv.APP_BASE_URL !== target.appBaseUrl;

			if (!codeNeedsUpdate && !envNeedsUpdate) {
				console.log(`[${target.name}] In sync (${target.functionName})`);
				continue;
			}

			if (args.dryRun) {
				console.log(
					`[${target.name}] Would update ${target.functionName} (code=${codeNeedsUpdate}, appBaseUrl=${envNeedsUpdate ? target.appBaseUrl : 'unchanged'})`,
				);
				continue;
			}

			if (codeNeedsUpdate) {
				runAws(['lambda', 'update-function-code', '--function-name', target.functionName, '--zip-file', `fileb://${zipFile}`], target.region);
				waitUntilUpdated(target.functionName, target.region);
			}

			if (envNeedsUpdate) {
				const desiredEnv = { ...currentEnv, APP_BASE_URL: target.appBaseUrl };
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

			console.log(
				`[${target.name}] Updated ${target.functionName} (code=${codeNeedsUpdate}, appBaseUrl=${envNeedsUpdate ? target.appBaseUrl : 'unchanged'})`,
			);
		}
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

main();
