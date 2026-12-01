const instanceInput = (data.auth.subdomain || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*/, '');
const host = instanceInput.includes('.') ? instanceInput : `${instanceInput}.service-now.com`;

const response = await ld.request({
  url: `https://${host}/oauth_token.do`,
  method: 'POST',
  headers: {
    'Content-Type': 'application/x-www-form-urlencoded',
  },
  body: {
    client_id: env.CLIENT_ID,
    client_secret: env.CLIENT_SECRET,
    code: data.input.code,
    grant_type: 'authorization_code',
    redirect_uri: data.input.redirectUrl,
    code_verifier: data.input.codeVerifier,
  },
});

return response.json;
