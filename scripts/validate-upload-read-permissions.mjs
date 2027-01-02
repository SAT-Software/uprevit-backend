import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const templatePath = path.join(root, "template.yaml");
const uploadReadEntryPoints = [
  "createPresignedGetUrl",
  "createPresignedGetUrlMap",
  "enrichItemsWithSignedUrls",
  "enrichUsersWithProfileAvatarUrls",
  "enrichWorkspaceWithLogoUrl",
  "enrichProjectsWithImageUrls",
  "enrichDepartmentsWithImageUrls",
  "headUploadObject",
  "readUploadObjectPrefix",
  "getUploadObjectStream",
  "isWorkspaceAssetAvailable",
  "movePendingWorkspaceAssetToWorkspace",
  "signProductTeamAvatars",
  "withAttachmentUrls",
  "parseDiscussionAttachments",
  "loadSignedUrlMap",
  "generateProductPDFExport",
  "generateWorkbookTabPDFExport",
  "processWorkspaceExportStep",
  "recordCommittedUploadIfNew",
  "recordUploadCommitsFromPayload",
  "assertNewUploadCommitsAllowed",
  "reconcileExpiredUploadGrants",
];
const entryPointPattern = new RegExp(`\\b(?:${uploadReadEntryPoints.join("|")})\\b`);

const template = fs.readFileSync(templatePath, "utf8");
const lines = template.replace(/^ *#.*$/gm, "").split(/\r?\n/);
const resourcesStart = lines.findIndex((line) => line === "Resources:");
const outputsStart = lines.findIndex((line) => line === "Outputs:");
const resourcesLines = lines.slice(resourcesStart + 1, outputsStart === -1 ? undefined : outputsStart);

const blocks = [];
let currentBlock = null;
for (const line of resourcesLines) {
  const start = line.match(/^  ([A-Za-z0-9]+):\s*$/);
  if (start) {
    if (currentBlock) blocks.push(currentBlock);
    currentBlock = { name: start[1], lines: [] };
  } else if (currentBlock) {
    currentBlock.lines.push(line);
  }
}
if (currentBlock) blocks.push(currentBlock);

const errors = [];
const policyBlock = blocks.find((block) => block.name === "UploadsReadPolicy");
const policyText = policyBlock ? policyBlock.lines.join("\n") : "";
const uploadsPrefix = '!Sub "arn:aws:s3:::${UploadsBucket}/uploads/*"';
const statement = policyText.split("Statement:")[1]?.trim().replace(/\s+/g, " ");
if (
  !policyText.includes("Type: AWS::IAM::ManagedPolicy") ||
  statement !== `- Effect: Allow Action: - s3:GetObject Resource: ${uploadsPrefix}`
) {
  errors.push("UploadsReadPolicy must be an AWS::IAM::ManagedPolicy allowing only s3:GetObject on arn:aws:s3:::${UploadsBucket}/uploads/*");
}

const policyUsers = [];
const uploadReadFunctions = [];

for (const block of blocks) {
  const text = block.lines.join("\n");
  if (!text.includes("Type: AWS::Serverless::Function")) continue;
  const handler = text.match(/^\s+Handler:\s*(\S+)/m)?.[1];
  if (!handler) continue;

  const policiesIndex = block.lines.findIndex((line) => /^      Policies:\s*$/.test(line));
  let policiesText = "";
  if (policiesIndex !== -1) {
    const policyLines = [];
    for (let index = policiesIndex + 1; index < block.lines.length; index += 1) {
      const line = block.lines[index];
      if (line.trim() && !/^        /.test(line)) break;
      policyLines.push(line);
    }
    policiesText = policyLines.join("\n");
  }

  const usesSharedPolicy = /^ +- !Ref UploadsReadPolicy *$/m.test(policiesText);
  const hasInlineUploadsRead = policiesText.split("- Effect:").some((statement) =>
    statement.trimStart().startsWith("Allow") &&
    /^ +- s3:GetObject *$/m.test(statement) &&
    statement.includes(uploadsPrefix)
  );

  const modulePath = handler.split(".")[0];
  const handlerFile = path.join(root, "src", `${modulePath}.ts`);
  const source = fs.existsSync(handlerFile) ? fs.readFileSync(handlerFile, "utf8") : "";
  const requiresUploadsRead = entryPointPattern.test(source);

  if (requiresUploadsRead) {
    uploadReadFunctions.push(block.name);
    if (!usesSharedPolicy && !hasInlineUploadsRead) {
      errors.push(`${block.name}: ${handler} signs/reads uploads but has no scoped uploads read permission`);
    }
  }
  if (usesSharedPolicy) {
    policyUsers.push(block.name);
    if (!requiresUploadsRead) {
      errors.push(`${block.name}: UploadsReadPolicy is attached but ${handler} does not read uploads`);
    }
  }
}

if (errors.length > 0) {
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}

console.log(`Uploads read permissions valid for ${uploadReadFunctions.length} handlers (${policyUsers.length} use UploadsReadPolicy).`);
