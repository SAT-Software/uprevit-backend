const DEFAULT_ASSET_BASE_URL = 'https://dncq73ywgnkr9.cloudfront.net';

const POOL_APP_URLS = {
	'us-east-1_mpuQjaoL2': 'https://dev-app.uprevit.com',
	'us-east-1_jlSieeaKH': 'https://demo-app.uprevit.com',
	'us-east-1_BJXuiSbD9': 'https://app.uprevit.com',
};

const EMAIL_STYLES = `
	:root { color-scheme: light dark; supported-color-schemes: light dark; }
	.logo-dark { display: none !important; max-height: 0 !important; overflow: hidden !important; mso-hide: all !important; }
	@media only screen and (max-width: 600px) {
		.outer-pad { padding: 20px 12px !important; }
		.card-pad { padding: 28px 20px !important; }
		.email-h1 { font-size: 20px !important; line-height: 26px !important; }
		.otp-code { font-size: 30px !important; letter-spacing: 0.16em !important; }
		.cta-link { display: block !important; width: 100% !important; box-sizing: border-box !important; text-align: center !important; }
	}
	@media (prefers-color-scheme: dark) {
		body, .email-bg { background-color: #090909 !important; color: #ededed !important; }
		.email-card { background-color: #0e0e0e !important; border-color: #242424 !important; }
		.logo-light { display: none !important; max-height: 0 !important; overflow: hidden !important; }
		.logo-dark { display: block !important; max-height: none !important; overflow: visible !important; }
		.text-ink, .text-ink a { color: #ededed !important; }
		.text-body { color: #a1a1a1 !important; }
		.text-muted, .text-muted a { color: #8c8c8c !important; }
		.text-faint, .text-faint a { color: #6e6e6e !important; }
		.surface-box { background-color: #141414 !important; border-color: #262626 !important; }
		.otp-code { color: #c49eff !important; }
		.brand-link { color: #c49eff !important; }
		.btn-primary { background-color: #8f40ff !important; color: #ffffff !important; }
		.btn-secondary { background-color: #141414 !important; border-color: #262626 !important; color: #ededed !important; }
		.hairline { border-color: #222222 !important; }
	}
	[data-ogsc] .email-bg { background-color: #090909 !important; }
	[data-ogsc] .email-card { background-color: #0e0e0e !important; border-color: #242424 !important; }
	[data-ogsc] .logo-light { display: none !important; }
	[data-ogsc] .logo-dark { display: block !important; max-height: none !important; overflow: visible !important; }
	[data-ogsc] .text-ink, [data-ogsc] .text-ink a { color: #ededed !important; }
	[data-ogsc] .text-body { color: #a1a1a1 !important; }
	[data-ogsc] .text-muted, [data-ogsc] .text-muted a { color: #8c8c8c !important; }
	[data-ogsc] .surface-box { background-color: #141414 !important; border-color: #262626 !important; }
	[data-ogsc] .otp-code { color: #c49eff !important; }
	[data-ogsc] .brand-link { color: #c49eff !important; }
	[data-ogsc] .btn-primary { background-color: #8f40ff !important; color: #ffffff !important; }
	[data-ogsc] .btn-secondary { background-color: #141414 !important; border-color: #262626 !important; color: #ededed !important; }
	[data-ogsc] .hairline { border-color: #222222 !important; }
`;

function escapeHtml(value) {
	return String(value)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function sanitizeHttpUrl(value, fallback) {
	try {
		const parsed = new URL(value);
		if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
			return parsed.href.replace(/\/+$/, '');
		}
	} catch {
		// fall back to default
	}
	return fallback;
}

function resolveAppBaseUrl(userPoolId) {
	const fromEnv = process.env.APP_BASE_URL?.trim();
	const raw = fromEnv || POOL_APP_URLS[userPoolId] || 'https://app.uprevit.com';
	return sanitizeHttpUrl(raw, 'https://app.uprevit.com');
}

function renderShell({ title, badge, preheader, hiddenPlaceholder = '', bodyHtml, securityNote }) {
	const assetBase = sanitizeHttpUrl(process.env.EMAIL_ASSET_BASE_URL?.trim() || DEFAULT_ASSET_BASE_URL, DEFAULT_ASSET_BASE_URL);
	const logoLightUrl = escapeHtml(`${assetBase}/email/uprevit-logo-light.png`);
	const logoDarkUrl = escapeHtml(`${assetBase}/email/uprevit-logo-dark.png`);
	const year = new Date().getUTCFullYear();
	const safeTitle = escapeHtml(title);
	const safeBadge = escapeHtml(badge);
	const safePreheader = escapeHtml(preheader);
	const safeHidden = hiddenPlaceholder ? escapeHtml(hiddenPlaceholder) : '';

	return `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width,initial-scale=1" />
	<meta name="x-apple-disable-message-reformatting" />
	<meta name="color-scheme" content="light dark" />
	<meta name="supported-color-schemes" content="light dark" />
	<title>${safeTitle}</title>
	<style>${EMAIL_STYLES}</style>
</head>
<body class="email-bg" style="margin:0;padding:0;background-color:#f6f6f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#171717;-webkit-font-smoothing:antialiased;">
	<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${safePreheader}&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;</div>
	${safeHidden ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${safeHidden}</div>` : ''}
	<table role="presentation" class="email-bg" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f6f6f6;">
		<tr>
			<td class="outer-pad" align="center" style="padding:36px 16px;">
				<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;margin:0 auto;">
					<tr>
						<td style="padding:0 4px 18px;">
							<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
								<tr>
									<td valign="middle">
										<img class="logo-light" src="${logoLightUrl}" alt="Uprevit" width="108" height="28" style="display:block;border:0;outline:none;text-decoration:none;height:28px;width:auto;" />
										<img class="logo-dark" src="${logoDarkUrl}" alt="Uprevit" width="108" height="28" style="display:none;max-height:0;overflow:hidden;border:0;outline:none;text-decoration:none;height:28px;width:auto;" />
									</td>
									<td align="right" valign="middle">
										<span class="text-muted" style="font-size:12px;font-weight:500;line-height:16px;color:#737373;">${safeBadge}</span>
									</td>
								</tr>
							</table>
						</td>
					</tr>
					<tr>
						<td class="email-card card-pad" style="background-color:#ffffff;border:1px solid #e5e5e5;border-radius:12px;padding:32px;">
							${bodyHtml}
							<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:24px;">
								<tr>
									<td class="hairline" style="border-top:1px solid #ececec;padding-top:18px;">
										<p class="text-muted" style="margin:0;font-size:12px;line-height:18px;color:#737373;">${securityNote}</p>
									</td>
								</tr>
							</table>
						</td>
					</tr>
					<tr>
						<td align="center" style="padding:18px 8px 0;">
							<p class="text-faint" style="margin:0 0 4px;font-size:12px;line-height:18px;color:#8c8c8c;">Uprevit &#8212; Label documentation, review and release for medical device teams.</p>
							<p class="text-faint" style="margin:0;font-size:11px;line-height:16px;color:#8c8c8c;">&copy; ${year} Uprevit. All rights reserved. &middot; <a href="https://www.uprevit.com" target="_blank" style="color:#8c8c8c;text-decoration:none;">uprevit.com</a></p>
						</td>
					</tr>
				</table>
			</td>
		</tr>
	</table>
</body>
</html>`;
}

function renderCodeBlock(label, code, expiryHtml) {
	const safeLabel = escapeHtml(label);
	const safeCode = escapeHtml(code);
	return `
		<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0 12px;">
			<tr>
				<td class="surface-box" align="center" style="background-color:#fafafa;border:1px solid #e5e5e5;border-radius:10px;padding:22px 20px;">
					<p class="text-muted" style="margin:0 0 8px;font-size:11px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:#737373;">${safeLabel}</p>
					<p class="otp-code" style="margin:0;font-family:ui-monospace,SFMono-Regular,'SF Mono',Menlo,Consolas,'Liberation Mono',monospace;font-size:34px;font-weight:700;letter-spacing:0.18em;line-height:1.1;color:#7f22fe;">${safeCode}</p>
				</td>
			</tr>
		</table>
		<p class="text-muted" style="margin:0;font-size:12px;line-height:18px;color:#737373;text-align:center;">${expiryHtml}</p>
	`;
}

function signInOtpTemplate(code) {
	return renderShell({
		title: 'Your Uprevit sign-in code',
		badge: 'Sign-In Code',
		preheader: `Your Uprevit sign-in code: ${code}`,
		bodyHtml: `
			<h1 class="email-h1 text-ink" style="margin:0 0 10px;font-size:22px;font-weight:600;letter-spacing:-0.025em;line-height:28px;color:#171717;">Your sign-in code</h1>
			<p class="text-body" style="margin:0;font-size:14px;line-height:22px;color:#525252;">Enter the one-time code below to finish signing in to your Uprevit workspace. Do not share this code with anyone.</p>
			${renderCodeBlock('One-Time Code', code, 'This code is single-use and expires shortly.')}
		`,
		securityNote: 'Didn&#x27;t request this code? You can safely ignore this email &#8212; your account remains secure.',
	});
}

function signUpVerifyTemplate(code, appBaseUrl) {
	const safeAppUrl = escapeHtml(appBaseUrl);
	return renderShell({
		title: 'Verify your Uprevit account',
		badge: 'Email Verification',
		preheader: `Verify your Uprevit email address with code ${code}`,
		bodyHtml: `
			<h1 class="email-h1 text-ink" style="margin:0 0 10px;font-size:22px;font-weight:600;letter-spacing:-0.025em;line-height:28px;color:#171717;">Verify your email address</h1>
			<p class="text-body" style="margin:0;font-size:14px;line-height:22px;color:#525252;">Enter the verification code below to confirm your email and activate your Uprevit account.</p>
			${renderCodeBlock('Verification Code', code, 'This code expires in <strong class="text-ink" style="color:#171717;font-weight:600;">24 hours</strong>.')}
			<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:22px auto 0;">
				<tr>
					<td>
						<a href="${safeAppUrl}" target="_blank" class="btn-secondary cta-link" style="display:inline-block;background-color:#ffffff;border:1px solid #e5e5e5;border-radius:8px;padding:10px 18px;font-size:13px;font-weight:500;line-height:18px;color:#171717;text-decoration:none;">Open Uprevit &rarr;</a>
					</td>
				</tr>
			</table>
		`,
		securityNote: 'Didn&#x27;t create an account? You can safely ignore this email.',
	});
}

function verifyEmailChangeTemplate(code) {
	return renderShell({
		title: 'Verify your Uprevit email',
		badge: 'Email Verification',
		preheader: `Your Uprevit verification code: ${code}`,
		bodyHtml: `
			<h1 class="email-h1 text-ink" style="margin:0 0 10px;font-size:22px;font-weight:600;letter-spacing:-0.025em;line-height:28px;color:#171717;">Verify your email address</h1>
			<p class="text-body" style="margin:0;font-size:14px;line-height:22px;color:#525252;">Enter the verification code below to confirm this email address on your Uprevit account.</p>
			${renderCodeBlock('Verification Code', code, 'This code expires in <strong class="text-ink" style="color:#171717;font-weight:600;">24 hours</strong>.')}
		`,
		securityNote: 'Didn&#x27;t request this verification? You can safely ignore this email.',
	});
}

function forgotPasswordTemplate(code, appBaseUrl) {
	const safeAppUrl = escapeHtml(appBaseUrl);
	return renderShell({
		title: 'Reset your Uprevit password',
		badge: 'Password Reset',
		preheader: `Your Uprevit password reset code: ${code}`,
		bodyHtml: `
			<h1 class="email-h1 text-ink" style="margin:0 0 10px;font-size:22px;font-weight:600;letter-spacing:-0.025em;line-height:28px;color:#171717;">Reset your password</h1>
			<p class="text-body" style="margin:0;font-size:14px;line-height:22px;color:#525252;">We received a request to reset your Uprevit password. Enter the code below on the reset screen to choose a new password.</p>
			${renderCodeBlock('Reset Code', code, 'This code expires in <strong class="text-ink" style="color:#171717;font-weight:600;">1 hour</strong>.')}
			<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:22px auto 0;">
				<tr>
					<td>
						<a href="${safeAppUrl}" target="_blank" class="btn-secondary cta-link" style="display:inline-block;background-color:#ffffff;border:1px solid #e5e5e5;border-radius:8px;padding:10px 18px;font-size:13px;font-weight:500;line-height:18px;color:#171717;text-decoration:none;">Open Uprevit &rarr;</a>
					</td>
				</tr>
			</table>
		`,
		securityNote: 'Didn&#x27;t request a password reset? You can safely ignore this email &#8212; your password will not change.',
	});
}

function invitationTemplate(username, code, appBaseUrl) {
	const safeUsername = escapeHtml(username);
	const safeAppUrl = escapeHtml(appBaseUrl);
	return renderShell({
		title: "You've been invited to Uprevit",
		badge: 'Workspace Invite',
		preheader: "You've been invited to join Uprevit — sign in to get started",
		hiddenPlaceholder: code,
		bodyHtml: `
			<h1 class="email-h1 text-ink" style="margin:0 0 10px;font-size:22px;font-weight:600;letter-spacing:-0.025em;line-height:28px;color:#171717;">Welcome to Uprevit</h1>
			<p class="text-body" style="margin:0;font-size:14px;line-height:22px;color:#525252;">Your organization&#x27;s admin invited you to join their workspace on Uprevit. Sign in with your email address below to get started.</p>
			<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:22px 0;">
				<tr>
					<td class="surface-box" style="background-color:#fafafa;border:1px solid #e5e5e5;border-radius:10px;padding:16px 18px;">
						<p class="text-muted" style="margin:0 0 4px;font-size:11px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:#737373;">Sign-in email</p>
						<p class="text-ink" style="margin:0;font-size:15px;font-weight:500;line-height:22px;color:#171717;word-break:break-all;">${safeUsername}</p>
					</td>
				</tr>
			</table>
			<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 18px;">
				<tr>
					<td>
						<a href="${safeAppUrl}" target="_blank" class="btn-primary cta-link" style="display:inline-block;background-color:#7f22fe;border-radius:8px;padding:11px 22px;font-size:14px;font-weight:500;line-height:20px;color:#ffffff;text-decoration:none;">Open Uprevit</a>
					</td>
				</tr>
			</table>
			<p class="text-muted" style="margin:0 0 12px;font-size:12px;line-height:18px;color:#737373;">Sign in with your email &#8212; we&#x27;ll send a one-time code to verify it&#x27;s you.</p>
			<p class="text-muted" style="margin:0;font-size:12px;line-height:18px;color:#737373;word-break:break-all;">Or copy this link: <a href="${safeAppUrl}" target="_blank" class="brand-link" style="color:#7f22fe;text-decoration:none;">${safeAppUrl}</a></p>
		`,
		securityNote: 'If you weren&#x27;t expecting this invitation, you can ignore this email or contact your organization&#x27;s admin.',
	});
}

export const handler = async (event) => {
	const { triggerSource, request, userPoolId } = event;
	const code = request.codeParameter;
	const username = request.usernameParameter;
	const appBaseUrl = resolveAppBaseUrl(userPoolId);

	switch (triggerSource) {
		case 'CustomMessage_Authentication':
			event.response.emailSubject = 'Your Uprevit sign-in code';
			event.response.emailMessage = signInOtpTemplate(code);
			break;

		case 'CustomMessage_SignUp':
		case 'CustomMessage_ResendCode':
			event.response.emailSubject = 'Verify your Uprevit account';
			event.response.emailMessage = signUpVerifyTemplate(code, appBaseUrl);
			break;

		case 'CustomMessage_UpdateUserAttribute':
		case 'CustomMessage_VerifyUserAttribute':
			event.response.emailSubject = 'Verify your Uprevit email';
			event.response.emailMessage = verifyEmailChangeTemplate(code);
			break;

		case 'CustomMessage_ForgotPassword':
		case 'CustomMessage_AdminResetUserPassword':
			event.response.emailSubject = 'Reset your Uprevit password';
			event.response.emailMessage = forgotPasswordTemplate(code, appBaseUrl);
			break;

		case 'CustomMessage_AdminCreateUser':
			event.response.emailSubject = "You've been invited to Uprevit";
			event.response.emailMessage = invitationTemplate(username, code, appBaseUrl);
			break;

		default:
			break;
	}

	return event;
};
