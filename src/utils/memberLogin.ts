import { AdminGetUserCommand, CognitoIdentityProviderClient, UserNotFoundException } from '@aws-sdk/client-cognito-identity-provider';
import type { WithId } from 'mongodb';
import type { User } from '../models/user';
import { requireSafe } from './offboarding';

const cognito = new CognitoIdentityProviderClient({});

export const verifiedLogin = async (member: WithId<User>, sub: string) => {
	for (const Username of sub === member.cognitoSub ? [sub, member.email] : [sub]) {
		try {
			const result = await cognito.send(new AdminGetUserCommand({ UserPoolId: process.env.USER_POOL_ID!, Username }));
			const attr = (key: string) => result.UserAttributes?.find((v) => v.Name === key)?.Value;
			requireSafe(result.Username && attr('sub') === sub && attr('custom:userId') === String(member._id)
				&& attr('custom:workspaceId') === String(member.workspaceId), 'Login does not match this membership');
			return result.Username;
		} catch (error) {
			if (!(error instanceof UserNotFoundException)) throw error;
		}
	}
	return undefined;
};
