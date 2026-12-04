// Old profile pictures are deleted from Cloudinary only when they are our own uploads.
// Run: npm run test:profile-image
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
process.env.PROJ_ROOT ??= resolvePath(HERE, '..');
Object.assign(process.env, { CLOUDINARY_CLOUD_NAME: 'ours', CLOUDINARY_API_KEY: 'k', CLOUDINARY_API_SECRET: 's' });
register(pathToFileURL(resolvePath(HERE, 'invoice-ts-loader.mjs')).href);

const { profileImagePublicId } = await import('@/lib/cloudinary');

assert.equal(profileImagePublicId('https://res.cloudinary.com/ours/image/upload/v1732950000/sapoms/profile/abc123.jpg'), 'sapoms/profile/abc123');
assert.equal(profileImagePublicId('https://res.cloudinary.com/ours/image/upload/sapoms/profile/a.b.png'), 'sapoms/profile/a.b');
assert.equal(profileImagePublicId('https://res.cloudinary.com/other/image/upload/v1/sapoms/profile/abc.jpg'), null); // another account
assert.equal(profileImagePublicId('https://res.cloudinary.com/ours/image/upload/v1/sapoms/slider/abc.jpg'), null); // slider images
assert.equal(profileImagePublicId('https://example.com/sapoms/profile/abc.jpg'), null); // external link
assert.equal(profileImagePublicId(''), null);
assert.equal(profileImagePublicId(null), null);

console.log('profile image cleanup: ok');
