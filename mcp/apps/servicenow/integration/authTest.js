const instanceInput = (data.auth.subdomain || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*/, '');
const host = instanceInput.includes('.') ? instanceInput : `${instanceInput}.service-now.com`;

// The Table API evaluates javascript: expressions in encoded queries, so one
// request returns the user the access token belongs to.
const response = await ld.request({
  url: `https://${host}/api/now/table/sys_user`,
  method: 'GET',
  headers: {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Authorization: `Bearer ${data.auth.access_token}`,
  },
  params: {
    sysparm_query: 'sys_id=javascript:gs.getUserID()',
    sysparm_fields: 'email',
    sysparm_limit: '1',
  },
});

if (response.status !== 200 || !Array.isArray(response.json?.result) || response.json.result.length === 0) {
  return null;
}

return response.json.result[0];
