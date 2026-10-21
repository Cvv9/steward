export function dashboardAuthHeaders(cookie, token) {
  if (cookie) return { cookie };
  if (token) return { authorization: `Bearer ${token}` };
  return {};
}
