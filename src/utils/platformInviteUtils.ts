import {
	AdminGetUserCommand,
	AdminCreateUserCommand,
	AdminDeleteUserCommand,
	AdminUpdateUserAttributesCommand,
	AdminAddUserToGroupCommand,
	CognitoIdentityProviderClient,
	UserNotFoundException,
} from '@aws-sdk/client-cognito-identity-provider';
import { Db, ObjectId } from 'mongodb';
import { User } from '../models/user';

const cognito = new CognitoIdentityProviderClient({ region: process.env.AWS_REGION || 'us-east-1' });

export const normalizeInviteEmail = (email: string): string => email.trim().toLowerCase();

/** Raised when an invite email is already in use. */
export class InviteEmailConflictError extends Error {
	/**
	 * @param {string} message Error message
	 */
	constructor(message: string) {
		super(message);
		this.name = 'InviteEmailConflictError';
	}
}

/**
 * Returns true when a Cognito user already exists for the email.
 * @param {string} email Email address
 */
export const cognitoUserExists = async (email: string, member?: User): Promise<boolean> => {
	try {
		const user = await cognito.send(new AdminGetUserCommand({ UserPoolId: process.env.USER_POOL_ID!, Username: email }));
		const attributes = new Map(user.UserAttributes?.map(({ Name, Value }) => [Name, Value]));
		if (member && (!member.cognitoSub || attributes.get('sub') !== member.cognitoSub
			|| attributes.get('custom:userId') !== member._id?.toString()
			|| attributes.get('custom:workspaceId') !== member.workspaceId?.toString())) {
			throw new InviteEmailConflictError('Login does not match the removed member. Contact support.');
		}
		return true;
	} catch (error) {
		if (error instanceof UserNotFoundException) return false;
		throw error;
	}
};

/**
 * Returns the Cognito sub of an invite this workspace started but never finished (Cognito user
 * tagged with the workspace, no user record for the email), so a retried invite can resume instead of failing.
 * @param {Db} db Database
 * @param {string} email Normalized email address
 * @param {ObjectId} workspaceId Inviting workspace
 */
export const findUnfinishedWorkspaceInviteSub = async (
	db: Db,
	email: string,
	workspaceId: ObjectId,
): Promise<string | null> => {
	if (await db.collection<User>('users').findOne({ email })) return null;
	try {
		const { UserAttributes = [] } = await cognito.send(new AdminGetUserCommand({
			UserPoolId: process.env.USER_POOL_ID!,
			Username: email,
		}));
		const attribute = (name: string) => UserAttributes.find((item) => item.Name === name)?.Value;
		return attribute('custom:workspaceId') === workspaceId.toString() ? attribute('sub') ?? null : null;
	} catch (error) {
		if (error instanceof UserNotFoundException) return null;
		throw error;
	}
};

/**
 * Rejects emails already tied to any workspace or a pending provision (Cognito-only admin).
 * @param {Db} db Database
 * @param {string} email Email address
 */
export const assertEmailAvailableForProvisionInvite = async (
	db: Db,
	email: string,
): Promise<void> => {
	const existingUser = await db.collection<User>('users').findOne({ email });
	if (existingUser) {
		throw new InviteEmailConflictError(
			'This email is already associated with a workspace.',
		);
	}

	if (await cognitoUserExists(email)) {
		throw new InviteEmailConflictError(
			'This email already has a pending organization admin invite or Cognito account.',
		);
	}
};

/**
 * Rejects emails tied to a different workspace.
 * @param {Db} db Database
 * @param {string} email Email address
 * @param {ObjectId} workspaceId Target workspace ID
 */
export const assertEmailAvailableForWorkspaceAdminInvite = async (
	db: Db,
	email: string,
	workspaceId: ObjectId,
): Promise<void> => {
	const existingUser = await db.collection<User>('users').findOne({ email });
	if (!existingUser) {
		if (await cognitoUserExists(email)) {
			throw new InviteEmailConflictError(
				'This email is reserved for organization provisioning and cannot be invited to a workspace yet.',
			);
		}
		return;
	}

	if (!existingUser.workspaceId) {
		throw new InviteEmailConflictError(
			'This email is reserved for organization provisioning and cannot be invited to a workspace yet.',
		);
	}

	if (!existingUser.workspaceId.equals(workspaceId)) {
		throw new InviteEmailConflictError(
			'This email belongs to a different workspace and cannot be invited here.',
		);
	}

	if (existingUser.userType === 'admin') {
		throw new InviteEmailConflictError('This email is already a workspace admin in this workspace.');
	}

	throw new InviteEmailConflictError('This email is already a member of this workspace.');
};

/**
 * Rejects emails tied to a different workspace for member invites.
 * Inactive members in the same workspace are allowed (reactivation path).
 * @param {Db} db Database
 * @param {string} email Email address
 * @param {ObjectId} workspaceId Target workspace ID
 */
export const assertEmailAvailableForWorkspaceMemberInvite = async (
	db: Db,
	email: string,
	workspaceId: ObjectId,
): Promise<void> => {
	const normalizedEmail = normalizeInviteEmail(email);
	const existingUser = await db.collection<User>('users').findOne({ email: normalizedEmail })
		?? await db.collection<User>('users').findOne({
			email: { $regex: new RegExp(`^${normalizedEmail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
		});

	if (!existingUser) {
		if (await cognitoUserExists(normalizedEmail)) {
			throw new InviteEmailConflictError(
				'This email is reserved for organization provisioning and cannot be invited to a workspace yet.',
			);
		}
		return;
	}

	if (!existingUser.workspaceId) {
		throw new InviteEmailConflictError(
			'This email is reserved for organization provisioning and cannot be invited to a workspace yet.',
		);
	}

	if (!existingUser.workspaceId.equals(workspaceId)) {
		throw new InviteEmailConflictError(
			'This email belongs to a different workspace and cannot be invited here.',
		);
	}

	if (existingUser.status === 'inactive') {
		if (existingUser.erasureJobId) throw new InviteEmailConflictError('Personal data deletion is in progress');
		return;
	}

	if (existingUser.userType === 'admin') {
		throw new InviteEmailConflictError('This email is already a workspace admin in this workspace.');
	}

	throw new InviteEmailConflictError('This email is already a member of this workspace.');
};

export type CreateInvitedCognitoUserInput = {
	email: string;
	name: string;
	groupNames: string[];
	customAttributes?: Array<{ Name: string; Value: string }>;
};

/**
 * Creates a Cognito user, sets attributes, and adds them to groups.
 * @param {CreateInvitedCognitoUserInput} input Invited user details
 */
export const createInvitedCognitoUser = async (
	input: CreateInvitedCognitoUserInput,
): Promise<{ cognitoSub: string }> => {
	const createUserResponse = await cognito.send(new AdminCreateUserCommand({
		UserPoolId: process.env.USER_POOL_ID!,
		Username: input.email,
		UserAttributes: [{ Name: 'name', Value: input.name }],
		DesiredDeliveryMediums: ['EMAIL'],
	}));

	const newCognitoUser = createUserResponse.User;
	if (!newCognitoUser) throw new Error(`Failed to create Cognito user for ${input.email}`);

	const cognitoSub = newCognitoUser.Attributes?.find((attr) => attr.Name === 'sub')?.Value;
	if (!cognitoSub) throw new Error('New Cognito user sub not found.');

	if (input.customAttributes?.length) {
		await cognito.send(new AdminUpdateUserAttributesCommand({
			UserPoolId: process.env.USER_POOL_ID!,
			Username: input.email,
			UserAttributes: input.customAttributes,
		}));
	}

	for (const groupName of input.groupNames) {
		await cognito.send(new AdminAddUserToGroupCommand({
			UserPoolId: process.env.USER_POOL_ID!,
			Username: input.email,
			GroupName: groupName,
		}));
	}

	return { cognitoSub };
};

/**
 * Removes a Cognito user created during an invite flow (best-effort rollback).
 * @param {string} email Email address
 */
export const deleteCognitoInviteUser = async (email: string): Promise<void> => {
	try {
		await cognito.send(new AdminDeleteUserCommand({
			UserPoolId: process.env.USER_POOL_ID!,
			Username: email,
		}));
	} catch (error) {
		if (error instanceof UserNotFoundException) return;
		throw error;
	}
};
