const instanceInput = (data.auth.subdomain || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*/, '');
const host = instanceInput.includes('.') ? instanceInput : `${instanceInput}.service-now.com`;

// ServiceNow enforces PKCE on the authorization code flow.
return `https://${host}/oauth_auth.do?client_id=${env.CLIENT_ID}&response_type=code&scope=${data.input.scope}&redirect_uri=${encodeURIComponent(data.input.redirectUrl)}&state=${data.input.state}&code_challenge=${data.input.codeChallenge}&code_challenge_method=${data.input.codeChallengeMethod}`;
