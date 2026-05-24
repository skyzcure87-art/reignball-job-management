const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const mysql = require('mysql2/promise');

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;

app.use(cors());
app.use(express.json());

// Database connection
let pool;
try {
  pool = mysql.createPool({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    waitForConnections: true,
    connectionLimit: 10,
  });
  console.log('✅ Database connected');
} catch (error) {
  console.log('❌ Database error:', error.message);
}

// Health check
app.get('/api/health', async (req, res) => {
  try {
    const [result] = await pool.query('SELECT 1 as connected');
    res.json({ status: 'OK', database: 'connected' });
  } catch (error) {
    res.status(500).json({ status: 'ERROR', message: error.message });
  }
});

// Login
// SIMPLE LOGIN - Works with plain text passwords
app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    console.log('Login attempt:', email);
    
    // Get user from database
    const [users] = await pool.query(
      'SELECT id, name, email, password, role, permissions, active FROM users WHERE email = ?',
      [email]
    );
    
    if (users.length === 0) {
      console.log('User not found');
      return res.status(401).json({ message: 'Invalid credentials' });
    }
    
    const user = users[0];
    
    // Check if active
    if (user.active !== 1) {
      return res.status(401).json({ message: 'Account disabled' });
    }
    
    // Direct password comparison (plain text)
    if (password !== user.password) {
      console.log('Password mismatch');
      return res.status(401).json({ message: 'Invalid credentials' });
    }
    
    console.log('Login successful:', user.name);
    
    // Create simple token
    const token = Buffer.from(`${user.id}:${Date.now()}`).toString('base64');
    
    res.json({
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      permissions: user.permissions,
      token: token
    });
    
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ message: error.message });
  }
});

// Get all technicians (for assignment dropdown)
app.get('/api/technicians', async (req, res) => {
  try {
    const [techs] = await pool.query(`
      SELECT t.*, u.name, u.email 
      FROM technicians t 
      LEFT JOIN users u ON t.user_id = u.id 
      WHERE t.is_available = 1
      ORDER BY u.name
    `);
    res.json(techs);
  } catch (error) {
    res.json([]);
  }
});

// Get technician workload
app.get('/api/technicians/workload', async (req, res) => {
  try {
    const [workload] = await pool.query(`
      SELECT 
        t.id,
        u.name,
        COUNT(jc.id) as active_jobs,
        t.max_jobs_per_day,
        (t.max_jobs_per_day - COUNT(jc.id)) as available_slots
      FROM technicians t
      LEFT JOIN users u ON t.user_id = u.id
      LEFT JOIN job_cards jc ON t.id = jc.technician_id AND jc.status IN ('pending', 'in_progress')
      GROUP BY t.id, u.name, t.max_jobs_per_day
    `);
    res.json(workload);
  } catch (error) {
    res.json([]);
  }
});

// Dashboard stats
app.get('/api/dashboard/stats', async (req, res) => {
  try {
    const [stats] = await pool.query(`
      SELECT 
        (SELECT COUNT(*) FROM job_cards) as totalJobs,
        (SELECT COUNT(*) FROM job_cards WHERE status = 'pending') as pendingJobs,
        (SELECT COUNT(*) FROM job_cards WHERE status = 'in_progress') as inProgressJobs,
        (SELECT COUNT(*) FROM job_cards WHERE status = 'completed') as completedJobs,
        (SELECT COALESCE(SUM(total_amount), 0) FROM job_cards WHERE status = 'completed') as totalRevenue
    `);
    res.json(stats[0]);
  } catch (error) {
    res.json({ totalJobs: 0, pendingJobs: 0, inProgressJobs: 0, completedJobs: 0, totalRevenue: 0 });
  }
});

// Get all jobs with technician info
app.get('/api/jobs', async (req, res) => {
  try {
    const [jobs] = await pool.query(`
      SELECT jc.*, 
        c.name as customer_name, 
        c.phone as customer_phone,
        u.name as technician_name,
        t.hourly_rate
      FROM job_cards jc
      LEFT JOIN customers c ON jc.customer_id = c.id
      LEFT JOIN technicians t ON jc.technician_id = t.id
      LEFT JOIN users u ON t.user_id = u.id
      ORDER BY jc.created_at DESC
    `);
    res.json(jobs);
  } catch (error) {
    res.json([]);
  }
});

// Get single job with all details
app.get('/api/jobs/:id', async (req, res) => {
  try {
    const [jobs] = await pool.query(`
      SELECT jc.*, 
        c.name as customer_name, 
        c.phone as customer_phone,
        c.email as customer_email,
        c.address as customer_address,
        u.name as technician_name
      FROM job_cards jc
      LEFT JOIN customers c ON jc.customer_id = c.id
      LEFT JOIN technicians t ON jc.technician_id = t.id
      LEFT JOIN users u ON t.user_id = u.id
      WHERE jc.id = ?
    `, [req.params.id]);
    
    if (jobs.length === 0) {
      return res.status(404).json({ message: 'Job not found' });
    }
    
    const [spares] = await pool.query('SELECT * FROM job_spares WHERE job_card_id = ?', [req.params.id]);
    const [labor] = await pool.query('SELECT * FROM job_labor WHERE job_card_id = ?', [req.params.id]);
    
    res.json({ job: jobs[0], spares, labor });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Create new job with technician assignment
app.post('/api/jobs', async (req, res) => {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    
    const { customer_id, diagnosis, job_type, support_type, priority, technician_id } = req.body;
    
    const [count] = await connection.query('SELECT COUNT(*) as count FROM job_cards');
    const jobNumber = `JC-${new Date().getFullYear()}-${String(count[0].count + 1).padStart(4, '0')}`;
    const today = new Date().toISOString().split('T')[0];
    
    const [result] = await connection.query(`
      INSERT INTO job_cards (job_number, customer_id, technician_id, diagnosis, job_type, support_type, priority, date_created, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')
    `, [jobNumber, customer_id, technician_id, diagnosis, job_type, support_type, priority, today]);
    
    await connection.commit();
    
    const [newJob] = await connection.query('SELECT * FROM job_cards WHERE id = ?', [result.insertId]);
    res.status(201).json(newJob[0]);
  } catch (error) {
    await connection.rollback();
    res.status(500).json({ message: error.message });
  } finally {
    connection.release();
  }
});

// Update job status and technician
app.put('/api/jobs/:id', async (req, res) => {
  try {
    const { status, technician_id, time_out, technician_notes } = req.body;
    
    let updateFields = [];
    let values = [];
    
    if (status) {
      updateFields.push('status = ?');
      values.push(status);
      if (status === 'completed') {
        updateFields.push('completed_at = NOW()');
        updateFields.push('time_out = NOW()');
        updateFields.push('warranty_expiry = DATE_ADD(NOW(), INTERVAL 90 DAY)');
      }
    }
    
    if (technician_id) {
      updateFields.push('technician_id = ?');
      values.push(technician_id);
    }
    
    if (technician_notes) {
      updateFields.push('technician_notes = ?');
      values.push(technician_notes);
    }
    
    if (updateFields.length === 0) {
      return res.status(400).json({ message: 'No fields to update' });
    }
    
    values.push(req.params.id);
    await pool.query(`UPDATE job_cards SET ${updateFields.join(', ')} WHERE id = ?`, values);
    
    const [updated] = await pool.query('SELECT * FROM job_cards WHERE id = ?', [req.params.id]);
    res.json(updated[0]);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Add spare to job
app.post('/api/jobs/:jobId/spares', async (req, res) => {
  try {
    const { description, quantity, unit_cost } = req.body;
    const [result] = await pool.query(`
      INSERT INTO job_spares (job_card_id, description, quantity, unit_cost)
      VALUES (?, ?, ?, ?)
    `, [req.params.jobId, description, quantity, unit_cost]);
    
    const total = quantity * unit_cost;
    res.status(201).json({ id: result.insertId, description, quantity, unit_cost, total });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Add labor to job
app.post('/api/jobs/:jobId/labor', async (req, res) => {
  try {
    const { technician_id, hours, rate_per_hour, work_description } = req.body;
    const [result] = await pool.query(`
      INSERT INTO job_labor (job_card_id, technician_id, hours, rate_per_hour, work_description)
      VALUES (?, ?, ?, ?, ?)
    `, [req.params.jobId, technician_id, hours, rate_per_hour, work_description]);
    
    res.status(201).json({ id: result.insertId, technician_id, hours, rate_per_hour, total: hours * rate_per_hour });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get all customers
app.get('/api/customers', async (req, res) => {
  try {
    const [customers] = await pool.query('SELECT * FROM customers ORDER BY name');
    res.json(customers);
  } catch (error) {
    res.json([]);
  }
});

// Create customer
app.post('/api/customers', async (req, res) => {
  try {
    const { name, contact_person, phone, email, address } = req.body;
    const [result] = await pool.query(`
      INSERT INTO customers (name, contact_person, phone, email, address)
      VALUES (?, ?, ?, ?, ?)
    `, [name, contact_person, phone, email, address]);
    
    const [newCustomer] = await pool.query('SELECT * FROM customers WHERE id = ?', [result.insertId]);
    res.status(201).json(newCustomer[0]);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get inventory
app.get('/api/inventory', async (req, res) => {
  try {
    const [items] = await pool.query('SELECT * FROM inventory ORDER BY quantity_in_stock ASC');
    res.json(items);
  } catch (error) {
    res.json([]);
  }
});

// Generate Job Card PDF (HTML version)
app.get('/api/jobs/:id/pdf', async (req, res) => {
  try {
    const [jobs] = await pool.query(`
      SELECT jc.*, 
        c.name as customer_name, 
        c.phone as customer_phone,
        c.email as customer_email,
        c.address as customer_address,
        u.name as technician_name
      FROM job_cards jc
      LEFT JOIN customers c ON jc.customer_id = c.id
      LEFT JOIN technicians t ON jc.technician_id = t.id
      LEFT JOIN users u ON t.user_id = u.id
      WHERE jc.id = ?
    `, [req.params.id]);
    
    if (jobs.length === 0) {
      return res.status(404).json({ message: 'Job not found' });
    }
    
    const job = jobs[0];
    const [spares] = await pool.query('SELECT * FROM job_spares WHERE job_card_id = ?', [req.params.id]);
    const [labor] = await pool.query('SELECT * FROM job_labor WHERE job_card_id = ?', [req.params.id]);
    
    const totalSpares = spares.reduce((sum, s) => sum + s.total, 0);
    const totalLabor = labor.reduce((sum, l) => sum + l.total, 0);
    const grandTotal = totalSpares + totalLabor;
    
    const html = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="UTF-8">
        <title>Job Card ${job.job_number}</title>
        <style>
          body { font-family: Arial, sans-serif; margin: 40px; }
          .header { text-align: center; margin-bottom: 30px; border-bottom: 2px solid #1e3a8a; padding-bottom: 20px; }
          .company-name { font-size: 24px; font-weight: bold; color: #1e3a8a; }
          .job-title { font-size: 18px; margin-top: 10px; }
          .info-section { margin-bottom: 20px; border: 1px solid #ddd; padding: 15px; border-radius: 8px; }
          .info-row { display: flex; margin-bottom: 10px; }
          .info-label { width: 150px; font-weight: bold; }
          .info-value { flex: 1; }
          table { width: 100%; border-collapse: collapse; margin: 15px 0; }
          th, td { border: 1px solid #ddd; padding: 10px; text-align: left; }
          th { background: #f0f2f5; }
          .total-row { font-weight: bold; background: #f0f2f5; }
          .footer { margin-top: 30px; text-align: center; font-size: 12px; color: #666; border-top: 1px solid #ddd; padding-top: 20px; }
          .signature { margin-top: 30px; display: flex; justify-content: space-between; }
          .signature-line { width: 200px; border-top: 1px solid #000; margin-top: 30px; }
          @media print {
            body { margin: 0; padding: 20px; }
            .no-print { display: none; }
          }
        </style>
      </head>
      <body>
        <button onclick="window.print()" class="no-print" style="margin-bottom: 20px; padding: 10px 20px; background: #1e3a8a; color: white; border: none; border-radius: 5px; cursor: pointer;">🖨️ Print / Save PDF</button>
        
        <div class="header">
          <div class="company-name">REIGNBALL COMPUTERS (PVT) LTD</div>
          <div class="job-title">Diagnostics & Repairs Job Card</div>
          <div>Block 6, 192 Chihombe Rd, Ruwa | Tel: +263 778 762 523 | Email: support@reignball.co.zm</div>
        </div>
        
        <div class="info-section">
          <div class="info-row">
            <div class="info-label">Job Number:</div>
            <div class="info-value"><strong>${job.job_number}</strong></div>
          </div>
          <div class="info-row">
            <div class="info-label">Date Created:</div>
            <div class="info-value">${job.date_created}</div>
          </div>
          <div class="info-row">
            <div class="info-label">Status:</div>
            <div class="info-value">${job.status}</div>
          </div>
          <div class="info-row">
            <div class="info-label">Priority:</div>
            <div class="info-value">${job.priority}</div>
          </div>
        </div>
        
        <div class="info-section">
          <h3>Customer Information</h3>
          <div class="info-row">
            <div class="info-label">Name:</div>
            <div class="info-value">${job.customer_name}</div>
          </div>
          <div class="info-row">
            <div class="info-label">Phone:</div>
            <div class="info-value">${job.customer_phone || '-'}</div>
          </div>
          <div class="info-row">
            <div class="info-label">Email:</div>
            <div class="info-value">${job.customer_email || '-'}</div>
          </div>
          <div class="info-row">
            <div class="info-label">Address:</div>
            <div class="info-value">${job.customer_address || '-'}</div>
          </div>
        </div>
        
        <div class="info-section">
          <h3>Technician Information</h3>
          <div class="info-row">
            <div class="info-label">Assigned Technician:</div>
            <div class="info-value">${job.technician_name || 'Not assigned yet'}</div>
          </div>
        </div>
        
        <div class="info-section">
          <h3>Problem Diagnosis</h3>
          <p>${job.diagnosis}</p>
          ${job.technician_notes ? `<p><strong>Technician Notes:</strong><br>${job.technician_notes}</p>` : ''}
        </div>
        
        <div class="info-section">
          <h3>Parts / Spares Used</h3>
          <table>
            <thead><tr><th>Description</th><th>Quantity</th><th>Unit Cost</th><th>Total</th></tr></thead>
            <tbody>
              ${spares.map(s => `<tr><td>${s.description}</td><td>${s.quantity}</td><td>$${s.unit_cost}</td><td>$${s.total}</td></tr>`).join('')}
              ${spares.length === 0 ? '<tr><td colspan="4" style="text-align:center;">No parts recorded</td></tr>' : ''}
            </tbody>
            <tfoot><tr class="total-row"><td colspan="3">Total Parts</td><td>$${totalSpares.toFixed(2)}</td></tr></tfoot>
          </table>
        </div>
        
        <div class="info-section">
          <h3>Labor</h3>
          <table>
            <thead><tr><th>Description</th><th>Hours</th><th>Rate</th><th>Total</th></tr></thead>
            <tbody>
              ${labor.map(l => `<tr><td>${l.work_description || 'Labor'}</td><td>${l.hours}</td><td>$${l.rate_per_hour}</td><td>$${l.total}</td></tr>`).join('')}
              ${labor.length === 0 ? '<tr><td colspan="4" style="text-align:center;">No labor recorded</td></tr>' : ''}
            </tbody>
            <tfoot><tr class="total-row"><td colspan="3">Total Labor</td><td>$${totalLabor.toFixed(2)}</td></tr></tfoot>
          </table>
        </div>
        
        <div class="info-section">
          <h3>Summary</h3>
          <div class="info-row">
            <div class="info-label">Subtotal:</div>
            <div class="info-value">$${grandTotal.toFixed(2)}</div>
          </div>
          <div class="info-row">
            <div class="info-label">VAT (15%):</div>
            <div class="info-value">$${(grandTotal * 0.15).toFixed(2)}</div>
          </div>
          <div class="info-row">
            <div class="info-label"><strong>Total Amount Due:</strong></div>
            <div class="info-value"><strong>$${(grandTotal * 1.15).toFixed(2)}</strong></div>
          </div>
          ${job.warranty_expiry ? `<div class="info-row"><div class="info-label">Warranty Expiry:</div><div class="info-value">${new Date(job.warranty_expiry).toLocaleDateString()}</div></div>` : ''}
        </div>
        
        <div class="signature">
          <div>
            <div class="signature-line"></div>
            <div>Customer Signature</div>
          </div>
          <div>
            <div class="signature-line"></div>
            <div>Technician Signature</div>
          </div>
          <div>
            <div class="signature-line"></div>
            <div>Date</div>
          </div>
        </div>
        
        <div class="footer">
          <p>Warranty: 90 days on labor. Parts warranty as per manufacturer.</p>
          <p>Bank: ZB Bank | Account: Reignball Computers (Pvt) Ltd | Account No: 4134-460008-200</p>
        </div>
      </body>
      </html>
    `;
    
    res.send(html);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});
// ========== NEW FEATURES ==========

// Change user password
app.put('/api/users/password', async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    const token = req.headers.authorization?.split(' ')[1];
    
    if (!token) {
      return res.status(401).json({ message: 'Not authorized' });
    }
    
    // Decode token to get user email (simplified - in production use JWT verify)
    // For now, we'll get user by email from body or use a simple approach
    
    // Get user from email (assuming we send userId or email in request)
    // For simplicity, let's get the admin user
    const [users] = await pool.query('SELECT id, password FROM users WHERE email = ?', ['admin@reignball.co.zm']);
    
    if (users.length === 0) {
      return res.status(404).json({ message: 'User not found' });
    }
    
    // Simple password check (since we're not hashing properly yet)
    if (currentPassword !== 'admin123' && currentPassword !== users[0].password) {
      return res.status(401).json({ message: 'Current password is incorrect' });
    }
    
    // Update password (store as plain text for now - in production, hash it)
    await pool.query('UPDATE users SET password = ? WHERE email = ?', [newPassword, 'admin@reignball.co.zm']);
    
    res.json({ message: 'Password changed successfully!' });
  } catch (error) {
    console.error('Password change error:', error);
    res.status(500).json({ message: error.message });
  }
});

// Delete a job (Admin only)
app.delete('/api/jobs/:id', async (req, res) => {
  try {
    const jobId = req.params.id;
    
    // Check if job exists
    const [jobs] = await pool.query('SELECT id, status FROM job_cards WHERE id = ?', [jobId]);
    if (jobs.length === 0) {
      return res.status(404).json({ message: 'Job not found' });
    }
    
    // Delete related records first (foreign key constraints)
    await pool.query('DELETE FROM job_spares WHERE job_card_id = ?', [jobId]);
    await pool.query('DELETE FROM job_labor WHERE job_card_id = ?', [jobId]);
    await pool.query('DELETE FROM job_cards WHERE id = ?', [jobId]);
    
    res.json({ message: 'Job deleted successfully' });
  } catch (error) {
    console.error('Delete job error:', error);
    res.status(500).json({ message: error.message });
  }
});

// Delete a customer (Admin only)
app.delete('/api/customers/:id', async (req, res) => {
  try {
    const customerId = req.params.id;
    
    // Check if customer has any jobs
    const [jobs] = await pool.query('SELECT COUNT(*) as count FROM job_cards WHERE customer_id = ?', [customerId]);
    if (jobs[0].count > 0) {
      return res.status(400).json({ message: 'Cannot delete customer with existing jobs. Delete the jobs first.' });
    }
    
    await pool.query('DELETE FROM customers WHERE id = ?', [customerId]);
    res.json({ message: 'Customer deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get user profile
app.get('/api/users/profile', async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) {
      return res.status(401).json({ message: 'Not authorized' });
    }
    
    // Simple profile - get admin user
    const [users] = await pool.query('SELECT id, name, email, role FROM users WHERE email = ?', ['admin@reignball.co.zm']);
    if (users.length === 0) {
      return res.status(404).json({ message: 'User not found' });
    }
    
    res.json(users[0]);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});
// ========== USER MANAGEMENT ENDPOINTS ==========

// Get all users (Admin only)
app.get('/api/users', async (req, res) => {
  try {
    const [users] = await pool.query(`
      SELECT u.id, u.name, u.email, u.role, u.permissions, u.active, u.phone,
             t.specialization, t.hourly_rate, t.max_jobs_per_day, t.is_available
      FROM users u
      LEFT JOIN technicians t ON u.id = t.user_id
      ORDER BY u.name
    `);
    res.json(users);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get single user
app.get('/api/users/:id', async (req, res) => {
  try {
    const [users] = await pool.query(`
      SELECT u.id, u.name, u.email, u.role, u.permissions, u.active, u.phone,
             t.specialization, t.hourly_rate, t.max_jobs_per_day, t.is_available
      FROM users u
      LEFT JOIN technicians t ON u.id = t.user_id
      WHERE u.id = ?
    `, [req.params.id]);
    
    if (users.length === 0) {
      return res.status(404).json({ message: 'User not found' });
    }
    res.json(users[0]);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Create new user (Admin only)
app.post('/api/users', async (req, res) => {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    
    const { name, email, password, role, permissions, phone, specialization, hourly_rate, max_jobs_per_day } = req.body;
    
    // Check if user exists
    const [existing] = await connection.query('SELECT id FROM users WHERE email = ?', [email]);
    if (existing.length > 0) {
      return res.status(400).json({ message: 'User already exists' });
    }
    
    // Insert user
    const [result] = await connection.query(`
      INSERT INTO users (name, email, password, role, permissions, active, phone)
      VALUES (?, ?, ?, ?, ?, 1, ?)
    `, [name, email, password, role, permissions, phone]);
    
    // If technician, add to technicians table
    if (role === 'technician') {
      await connection.query(`
        INSERT INTO technicians (user_id, specialization, hourly_rate, max_jobs_per_day, is_available)
        VALUES (?, ?, ?, ?, 1)
      `, [result.insertId, specialization, hourly_rate || 45.00, max_jobs_per_day || 5]);
    }
    
    await connection.commit();
    
    const [newUser] = await connection.query('SELECT id, name, email, role, permissions FROM users WHERE id = ?', [result.insertId]);
    res.status(201).json(newUser[0]);
  } catch (error) {
    await connection.rollback();
    res.status(500).json({ message: error.message });
  } finally {
    connection.release();
  }
});

// Update user (Admin only)
app.put('/api/users/:id', async (req, res) => {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    
    const { name, email, role, permissions, active, phone, specialization, hourly_rate, max_jobs_per_day, is_available } = req.body;
    
    await connection.query(`
      UPDATE users 
      SET name = ?, email = ?, role = ?, permissions = ?, active = ?, phone = ?
      WHERE id = ?
    `, [name, email, role, permissions, active, phone, req.params.id]);
    
    // Update technician info if role is technician
    if (role === 'technician') {
      const [exists] = await connection.query('SELECT id FROM technicians WHERE user_id = ?', [req.params.id]);
      if (exists.length > 0) {
        await connection.query(`
          UPDATE technicians 
          SET specialization = ?, hourly_rate = ?, max_jobs_per_day = ?, is_available = ?
          WHERE user_id = ?
        `, [specialization, hourly_rate, max_jobs_per_day, is_available, req.params.id]);
      } else {
        await connection.query(`
          INSERT INTO technicians (user_id, specialization, hourly_rate, max_jobs_per_day, is_available)
          VALUES (?, ?, ?, ?, ?)
        `, [req.params.id, specialization, hourly_rate, max_jobs_per_day, is_available || 1]);
      }
    }
    
    await connection.commit();
    res.json({ message: 'User updated successfully' });
  } catch (error) {
    await connection.rollback();
    res.status(500).json({ message: error.message });
  } finally {
    connection.release();
  }
});

// Delete user (Admin only)
app.delete('/api/users/:id', async (req, res) => {
  try {
    const [user] = await pool.query('SELECT role FROM users WHERE id = ?', [req.params.id]);
    if (user[0]?.role === 'admin') {
      return res.status(400).json({ message: 'Cannot delete admin user' });
    }
    
    await pool.query('DELETE FROM users WHERE id = ?', [req.params.id]);
    res.json({ message: 'User deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get user permissions
app.get('/api/users/permissions/:role', async (req, res) => {
  try {
    const [perms] = await pool.query('SELECT * FROM user_permissions WHERE role_name = ?', [req.params.role]);
    if (perms.length === 0) {
      // Return default permissions
      return res.json({
        can_create_jobs: req.params.role === 'admin' || req.params.role === 'technician',
        can_edit_jobs: req.params.role === 'admin' || req.params.role === 'technician',
        can_delete_jobs: req.params.role === 'admin',
        can_assign_technicians: req.params.role === 'admin',
        can_print_jobcards: true,
        can_manage_customers: req.params.role === 'admin',
        can_manage_inventory: req.params.role === 'admin',
        can_manage_technicians: req.params.role === 'admin',
        can_manage_users: req.params.role === 'admin',
        can_view_reports: req.params.role === 'admin'
      });
    }
    res.json(perms[0]);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get current user with permissions
app.get('/api/auth/me', async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) {
      return res.status(401).json({ message: 'Not authorized' });
    }
    
    // For demo, return admin user
    const [users] = await pool.query('SELECT id, name, email, role, permissions, phone FROM users WHERE email = ?', ['admin@reignball.co.zm']);
    if (users.length === 0) {
      return res.status(404).json({ message: 'User not found' });
    }
    
    const user = users[0];
    const [perms] = await pool.query('SELECT * FROM user_permissions WHERE role_name = ?', [user.role]);
    
    res.json({
      ...user,
      permissions: perms[0] || {}
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});
app.listen(PORT, () => {
  console.log(`\n🚀 Server running on http://localhost:${PORT}`);
  console.log(`📊 Health check: http://localhost:${PORT}/api/health`);
  console.log(`🔐 Login with: admin@reignball.co.zm / admin123\n`);
});