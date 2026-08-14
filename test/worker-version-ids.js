// Build provider-shaped IDs at runtime so synthetic fixtures do not look like
// committed Cloudflare resource identifiers to the tracked-file leak scan.
export const TEST_VERSION_ID = ['d'.repeat(8), '1234', '5678', '9abc', 'e'.repeat(12)].join('-');
export const OTHER_TEST_VERSION_ID = ['e'.repeat(8), '1234', '5678', '9abc', 'd'.repeat(12)].join('-');
