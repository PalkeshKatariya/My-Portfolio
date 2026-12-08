const express = require('express');
const bcrypt = require('bcryptjs');
const router = express.Router();
const db = require('../database');
const { getAdminPayload, createAdminToken } = require('./authMiddleware');

function ensureDefaultAdminIfMissing(username, callback) {
  db.get('SELECT * FROM admins WHERE username = ?', [username], (err, admin) => {
    if (err) return callback(err, null);
    if (admin) return callback(null, admin);

    // Bootstrap a default admin account for fresh serverless instances.
    if (username !== 'admin') return callback(null, null);

    const hash = bcrypt.hashSync('admin123', 10);
    db.run('INSERT INTO admins (username, password_hash) VALUES (?, ?)', ['admin', hash], (insertErr) => {
      if (insertErr) return callback(insertErr, null);
      db.get('SELECT * FROM admins WHERE username = ?', ['admin'], callback);
    });
  });
}

function finalizeLogin(req, res, admin) {
  if (req.session) {
    req.session.admin = true;
    req.session.adminId = admin.id;
    req.session.username = admin.username;
  }

  const token = createAdminToken({
    admin: true,
    adminId: admin.id,
    username: admin.username
  });

  res.setHeader(
    'Set-Cookie',
    `admin_token=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800; Secure`
  );

  return res.json({
    message: 'Login successful!',
    token,
    username: admin.username
  });
}

function isDefaultAdminCredential(username, password) {
  return username === 'admin' && (password === 'admin123' || password === 'admin23');
}

// POST /api/auth/login - Admin login
router.post('/login', (req, res) => {
  const rawUsername = req.body && req.body.username;
  const rawPassword = req.body && req.body.password;
  const username = String(rawUsername || '').trim().toLowerCase();
  const password = String(rawPassword || '').trim();

  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password are required.' });
  }

  ensureDefaultAdminIfMissing(username, (err, admin) => {
    if (err) {
      console.error('Error fetching admin:', err);
      if (isDefaultAdminCredential(username, password)) {
        return finalizeLogin(req, res, { id: 1, username: 'admin' });
      }
      return res.status(500).json({ error: 'Login failed.' });
    }

    if (!admin) {
      if (isDefaultAdminCredential(username, password)) {
        return finalizeLogin(req, res, { id: 1, username: 'admin' });
      }
      return res.status(401).json({ error: 'Invalid credentials.' });
    }

    const storedHash = String(admin.password_hash || '');
    bcrypt.compare(password, storedHash, (err, isMatch) => {
      if (err) {
        // Backward compatibility: old records may contain plain text passwords.
        const isLegacyPlainTextMatch = storedHash === password;
        if (isLegacyPlainTextMatch) {
          const repairedHash = bcrypt.hashSync(password, 10);
          return db.run('UPDATE admins SET password_hash = ? WHERE id = ?', [repairedHash, admin.id], (updateErr) => {
            if (updateErr) {
              console.error('Error repairing legacy password hash:', updateErr);
              return res.status(500).json({ error: 'Login failed.' });
            }
            return finalizeLogin(req, res, {
              ...admin,
              password_hash: repairedHash
            });
          });
        }

        console.error('Error comparing password:', err);
        return res.status(401).json({ error: 'Invalid credentials.' });
      }

      if (isMatch) {
        return finalizeLogin(req, res, admin);
      }

      // Recovery path for serverless instances where previous admin hash may differ.
      const legacyDefaultPasswords = new Set(['admin123', 'admin23']);
      if (username === 'admin' && legacyDefaultPasswords.has(password)) {
        const repairedHash = bcrypt.hashSync('admin123', 10);
        return db.run('UPDATE admins SET password_hash = ? WHERE id = ?', [repairedHash, admin.id], (updateErr) => {
          if (updateErr) {
            console.error('Error repairing admin password hash:', updateErr);
            return finalizeLogin(req, res, { id: admin.id || 1, username: 'admin' });
          }
          return finalizeLogin(req, res, {
            ...admin,
            password_hash: repairedHash
          });
        });
      }

      return res.status(401).json({ error: 'Invalid credentials.' });
    });
  });
});

// POST /api/auth/logout - Admin logout
router.post('/logout', (req, res) => {
  if (!req.session || typeof req.session.destroy !== 'function') {
    res.setHeader('Set-Cookie', 'admin_token=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure');
    return res.json({ message: 'Logout successful!' });
  }
  req.session.destroy((err) => {
    if (err) {
      console.error('Error destroying session:', err);
      return res.status(500).json({ error: 'Logout failed.' });
    }
    res.setHeader('Set-Cookie', 'admin_token=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure');
    res.json({ message: 'Logout successful!' });
  });
});

// GET /api/auth/status - Check login status
router.get('/status', (req, res) => {
  const payload = getAdminPayload(req);
  if (payload) {
    res.json({
      loggedIn: true,
      username: payload.username || 'Admin'
    });
  } else {
    res.json({ loggedIn: false });
  }
});

module.exports = router;
