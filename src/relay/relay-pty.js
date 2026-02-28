#!/usr/bin/env node

/**
 * relay-pty.js
 * Uses node-imap to monitor email and inject commands into Claude Code.
 *
 * Injection priority:
 *   1. PTY bridge  — if bridge-client.js is connected (cross-platform, no tmux needed)
 *   2. tmux        — if tmux is installed and a session exists
 *   3. SmartInjector — clipboard + notification fallback (cross-platform, manual paste)
 */

const path = require('path');
const envPath = path.join(__dirname, '../../.env');
require('dotenv').config({ path: envPath });
const Imap = require('node-imap');
const { simpleParser } = require('mailparser');
const { existsSync, readFileSync, writeFileSync } = require('fs');
const pino = require('pino');
const PtyBridgeServer = require('./pty-bridge-server');

// Configure logging
const log = pino({
    level: process.env.LOG_LEVEL || 'info',
    transport: {
        target: 'pino-pretty',
        options: {
            colorize: true,
            translateTime: 'HH:MM:ss'
        }
    }
});

// Global configuration
const SESS_PATH = process.env.SESSION_MAP_PATH || path.join(__dirname, '../data/session-map.json');
const PROCESSED_PATH = path.join(__dirname, '../data/processed-messages.json');
const SENT_MESSAGES_PATH = path.join(__dirname, '../data/sent-messages.json');

// PTY Bridge Server (cross-platform injection — bridge-client.js connects here)
const bridgeServer = new PtyBridgeServer(log);
const ALLOWED_SENDERS = (process.env.ALLOWED_SENDERS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const PTY_POOL = new Map();
let PROCESSED_MESSAGES = new Set();

// Load processed messages
function loadProcessedMessages() {
    if (existsSync(PROCESSED_PATH)) {
        try {
            const data = JSON.parse(readFileSync(PROCESSED_PATH, 'utf8'));
            const now = Date.now();
            // Keep only records from the last 7 days
            const validMessages = data.filter(item => (now - item.timestamp) < 7 * 24 * 60 * 60 * 1000);
            PROCESSED_MESSAGES = new Set(validMessages.map(item => item.id));
            // Update file, remove expired records
            saveProcessedMessages();
        } catch (error) {
            log.error({ error }, 'Failed to load processed messages');
            PROCESSED_MESSAGES = new Set();
        }
    }
}

// Save processed messages
function saveProcessedMessages() {
    try {
        const now = Date.now();
        const data = Array.from(PROCESSED_MESSAGES).map(id => ({
            id,
            timestamp: now
        }));
        
        // Ensure directory exists
        const dir = path.dirname(PROCESSED_PATH);
        if (!existsSync(dir)) {
            require('fs').mkdirSync(dir, { recursive: true });
        }
        
        writeFileSync(PROCESSED_PATH, JSON.stringify(data, null, 2));
    } catch (error) {
        log.error({ error }, 'Failed to save processed messages');
    }
}

// Load session mapping
function loadSessions() {
    if (!existsSync(SESS_PATH)) return {};
    try {
        return JSON.parse(readFileSync(SESS_PATH, 'utf8'));
    } catch (error) {
        log.error({ error }, 'Failed to load session map');
        return {};
    }
}

// Check if sender is in whitelist
function isAllowed(fromAddress) {
    if (!fromAddress) return false;
    const addr = fromAddress.toLowerCase();
    return ALLOWED_SENDERS.some(allowed => addr.includes(allowed));
}

// Extract Claude-Code-Remote token from subject
function extractTokenFromSubject(subject = '') {
    const patterns = [
        /\[Claude-Code-Remote\s+#([A-Z0-9]+)\]/,
        /Re:\s*\[Claude-Code-Remote\s+#([A-Z0-9]+)\]/
    ];
    
    for (const pattern of patterns) {
        const match = subject.match(pattern);
        if (match) return match[1];
    }
    
    return null;
}

// Clean email text
function cleanEmailText(text = '') {
    const lines = text.split(/\r?\n/);
    const cleanLines = [];
    
    for (const line of lines) {
        // Detect quoted content (more comprehensive detection)
        if (line.includes('-----Original Message-----') ||
            line.includes('--- Original Message ---') ||
            line.includes('at') && line.includes('wrote:') ||
            line.includes('On') && line.includes('wrote:') ||
            line.includes('Session ID:') ||
            line.includes('Session ID:') ||
            line.includes(`<${process.env.SMTP_USER}>`) ||
            line.includes('Claude-Code-Remote Notification System') ||
            line.includes('on 2025') && line.includes('wrote:') ||
            line.match(/^>.*/) ||  // Quote lines start with >
            line.includes('From:') && line.includes('@') ||
            line.includes('To:') && line.includes('@') ||
            line.includes('Subject:') ||
            line.includes('Sent:') ||
            line.includes('Date:')) {
            break;
        }
        
        // Detect email signature
        if (line.match(/^--\s*$/) || 
            line.includes('Sent from') ||
            line.includes('Sent from my') ||
            line.includes('Best regards') ||
            line.includes('Sincerely')) {
            break;
        }
        
        cleanLines.push(line);
    }
    
    // Get valid content
    const cleanText = cleanLines.join('\n').trim();
    
    // Find actual command content (skip greetings, etc.)
    const contentLines = cleanText.split(/\r?\n/).filter(l => l.trim().length > 0);
    
    // Collect all valid command lines (support multi-line commands)
    const validCommandLines = [];
    
    for (const line of contentLines) {
        const trimmedLine = line.trim();
        
        // Skip common greetings (but only if they're standalone)
        if (trimmedLine.match(/^(hi|hello|thank you|thanks|ok|yes)$/i)) {
            continue;
        }
        
        // Skip remaining email quotes
        if (trimmedLine.includes('Claude-Code-Remote Notification System') ||
            trimmedLine.includes(`<${process.env.SMTP_USER}>`) ||
            trimmedLine.includes('on 2025')) {
            continue;
        }
        
        // Collect valid command lines
        if (trimmedLine.length > 0) {
            validCommandLines.push(trimmedLine);
        }
    }
    
    // Join all valid lines to form the complete command
    if (validCommandLines.length > 0) {
        const fullCommand = validCommandLines.join('\n').slice(0, 8192);
        const deduplicatedCommand = deduplicateCommand(fullCommand);
        return deduplicatedCommand;
    }
    
    // If no obvious command is found, return first non-empty line (and deduplicate)
    const firstLine = contentLines[0] || '';
    const command = firstLine.slice(0, 8192).trim();
    return deduplicateCommand(command);
}

// Deduplicate command text (handle cases like: "drink cola okay drink cola okay" -> "drink cola okay")
function deduplicateCommand(command) {
    if (!command || command.length === 0) {
        return command;
    }
    
    // Check if command is self-repeating
    const length = command.length;
    for (let i = 1; i <= Math.floor(length / 2); i++) {
        const firstPart = command.substring(0, i);
        const remaining = command.substring(i);
        
        // Check if remaining part completely repeats the first part
        if (remaining === firstPart.repeat(Math.floor(remaining.length / firstPart.length))) {
            // Found repetition pattern, return first part
            log.debug({ 
                originalCommand: command, 
                deduplicatedCommand: firstPart,
                pattern: firstPart
            }, 'Detected and removed command duplication');
            return firstPart;
        }
    }
    
    // No repetition detected, return original command
    return command;
}

// Unattended remote command injection
// Priority: 1. PTY bridge  2. tmux  3. SmartInjector (clipboard fallback)
async function injectCommandRemote(token, command) {
    const sessions = loadSessions();
    const session = sessions[token];

    if (!session) {
        log.warn({ token }, 'Session not found');
        return false;
    }

    // Check if session has expired
    const now = Math.floor(Date.now() / 1000);
    if (session.expiresAt && session.expiresAt < now) {
        log.warn({ token }, 'Session expired');
        return false;
    }

    try {
        log.info({ token, command }, 'Starting remote command injection');

        // Method 1: PTY bridge (cross-platform — requires bridge-client.js running)
        if (bridgeServer.connectionCount > 0) {
            const bridgeResult = await bridgeServer.injectCommand(session.cwd, command);
            if (bridgeResult) {
                log.info({ token }, 'PTY bridge injection successful');
                return true;
            }
            log.warn({ token }, 'PTY bridge injection failed, trying tmux');
        }

        // Method 2: tmux (macOS / Linux with tmux installed)
        const TmuxInjector = require('./tmux-injector');
        const tmuxSessionName = session.tmuxSession || 'claude-taskping';
        const tmuxInjector = new TmuxInjector(log, tmuxSessionName);

        const tmuxResult = await tmuxInjector.injectCommandFull(token, command);

        if (tmuxResult.success) {
            log.info({ token, session: tmuxResult.session }, 'Tmux remote injection successful');
            return true;
        }

        log.warn({ token, error: tmuxResult.error }, 'Tmux injection failed, trying SmartInjector fallback');

        // Method 3: SmartInjector — cross-platform clipboard + notification (manual paste)
        const SmartInjector = require('./smart-injector');
        const smartInjector = new SmartInjector(log);

        const smartResult = await smartInjector.injectCommand(token, command);

        if (smartResult) {
            log.info({ token }, 'SmartInjector fallback succeeded (clipboard)');
            return true;
        }

        log.error({ token }, 'All remote injection methods failed');
        return false;

    } catch (error) {
        log.error({ error, token }, 'Failed to inject command remotely');
        return false;
    }
}

// Handle email message
async function handleMailMessage(parsed) {
    try {
        log.debug({ uid: parsed.uid, messageId: parsed.messageId }, 'handleMailMessage called');
        
        // Check if this is a system-sent email
        const messageId = parsed.messageId;
        if (await isSystemSentEmail(messageId)) {
            log.info({ messageId }, 'Skipping system-sent email');
            await removeFromSentMessages(messageId);
            return;
        }
        
        // Simplified duplicate detection (UID already checked earlier)
        const uid = parsed.uid;
        
        // Only perform additional checks for emails without UID
        if (!uid) {
            const identifier = messageId;
            if (identifier && PROCESSED_MESSAGES.has(identifier)) {
                log.debug({ messageId, identifier }, 'Message already processed by messageId, skipping');
                return;
            }
            
            // Content hash deduplication (as last resort)
            const emailSubject = parsed.subject || '';
            const emailDate = parsed.date || new Date();
            const contentHash = `${emailSubject}_${emailDate.getTime()}`;
            
            if (PROCESSED_MESSAGES.has(contentHash)) {
                log.debug({ subject: emailSubject, date: emailDate, contentHash }, 'Message already processed by content hash, skipping');
                return;
            }
        }
        
        // Verify sender
        if (!isAllowed(parsed.from?.text || '')) {
            log.warn({ from: parsed.from?.text }, 'Sender not allowed');
            return;
        }
        
        // Extract token
        const subject = parsed.subject || '';
        const token = extractTokenFromSubject(subject);
        
        if (!token) {
            log.warn({ subject }, 'No token found in email');
            return;
        }
        
        // Extract command - add detailed debugging
        log.debug({ 
            token, 
            rawEmailText: parsed.text?.substring(0, 500),
            emailSubject: parsed.subject 
        }, 'Raw email content before cleaning');
        
        const command = cleanEmailText(parsed.text);
        
        log.debug({ 
            token, 
            cleanedCommand: command,
            commandLength: command?.length 
        }, 'Email content after cleaning');
        
        if (!command) {
            log.warn({ token }, 'No command found in email');
            return;
        }
        
        log.info({ token, command }, 'Processing email command');
        
        // Unattended remote command injection (tmux priority, smart fallback)
        const success = await injectCommandRemote(token, command);
        
        if (!success) {
            log.warn({ token }, 'Could not inject command');
            return;
        }
        
        // Mark as processed (only mark after successful processing)
        if (uid) {
            // Mark UID as processed
            PROCESSED_MESSAGES.add(uid);
            log.debug({ uid }, 'Marked message UID as processed');
        } else {
            // For emails without UID, use messageId and content hash
            if (messageId) {
                PROCESSED_MESSAGES.add(messageId);
                log.debug({ messageId }, 'Marked message as processed by messageId');
            }
            
            // Content hash marking
            const emailSubject = parsed.subject || '';
            const emailDate = parsed.date || new Date();
            const contentHash = `${emailSubject}_${emailDate.getTime()}`;
            PROCESSED_MESSAGES.add(contentHash);
            log.debug({ contentHash }, 'Marked message as processed by content hash');
        }
        
        // Persist processed messages
        saveProcessedMessages();
        
        log.info({ token }, 'Command injected successfully via remote method');
        
    } catch (error) {
        log.error({ error }, 'Failed to handle email message');
    }
}

// Start IMAP listening
function startImap() {
    // First load processed messages
    loadProcessedMessages();

    // Start PTY bridge server so bridge-client.js can connect
    bridgeServer.start().catch((err) => {
        log.warn({ err: err.message }, 'PTY bridge server failed to start — PTY bridge injection will be unavailable');
    });

    log.info('Starting relay-pty service', {
        mode: 'pty',
        imapHost: process.env.IMAP_HOST,
        imapUser: process.env.IMAP_USER,
        allowedSenders: ALLOWED_SENDERS,
        sessionMapPath: SESS_PATH,
        processedCount: PROCESSED_MESSAGES.size
    });
    
    const imap = new Imap({
        user: process.env.IMAP_USER,
        password: process.env.IMAP_PASS,
        host: process.env.IMAP_HOST,
        port: parseInt(process.env.IMAP_PORT) || 993,
        tls: process.env.IMAP_SECURE === 'true',
        connTimeout: 60000,
        authTimeout: 30000,
        keepalive: true
    });
    
    imap.once('ready', function() {
        log.info('Connected to IMAP server');
        
        imap.openBox('INBOX', false, function(err, box) {
            if (err) {
                log.error({ error: err.message }, 'Failed to open INBOX');
                return;
            }
            
            log.info(`Mailbox opened: ${box.messages.total} total messages, ${box.messages.new} new`);
            
            // Only process existing unread emails at startup
            processExistingEmails(imap);
            
            // Listen for new emails (main mechanism)
            imap.on('mail', function(numNewMsgs) {
                log.info({ newMessages: numNewMsgs }, 'New mail arrived');
                // Add delay to avoid conflicts with existing email processing
                setTimeout(() => {
                    processNewEmails(imap);
                }, 1000);
            });
            
            // Periodic check for new emails (backup only, extended interval)
            setInterval(() => {
                log.debug('Periodic email check...');
                processNewEmails(imap);
            }, 120000); // Check every 2 minutes, reduced frequency
        });
    });
    
    imap.once('error', function(err) {
        log.error({ error: err.message }, 'IMAP error');
        // Reconnection mechanism
        setTimeout(() => {
            log.info('Attempting to reconnect...');
            startImap();
        }, 10000);
    });
    
    imap.once('end', function() {
        log.info('IMAP connection ended');
    });
    
    imap.connect();
    
    // Graceful shutdown
    process.on('SIGINT', () => {
        log.info('Shutting down gracefully...');
        imap.end();
        process.exit(0);
    });
}

// Process existing emails
function processExistingEmails(imap) {
    // Search unread emails
    imap.search(['UNSEEN'], function(err, results) {
        if (err) {
            log.error({ error: err.message }, 'Failed to search emails');
            return;
        }
        
        if (results.length > 0) {
            log.info(`Found ${results.length} unread messages`);
            log.debug({ uids: results }, 'Unread message UIDs');
            fetchAndProcessEmails(imap, results);
        } else {
            log.debug('No unread messages found');
        }
    });
}

// Process new emails
function processNewEmails(imap) {
    // Search emails from the last 5 minutes
    const since = new Date();
    since.setMinutes(since.getMinutes() - 5);
    const sinceStr = since.toISOString().split('T')[0]; // YYYY-MM-DD
    
    imap.search([['SINCE', sinceStr], 'UNSEEN'], function(err, results) {
        if (err) {
            log.error({ error: err.message }, 'Failed to search new emails');
            return;
        }
        
        if (results.length > 0) {
            log.info(`Found ${results.length} new messages`);
            fetchAndProcessEmails(imap, results);
        }
    });
}

// Fetch and process emails
function fetchAndProcessEmails(imap, uids) {
    log.debug({ uids }, 'Starting to fetch emails');
    const fetch = imap.fetch(uids, { 
        bodies: '',  // Get complete email
        markSeen: true  // Mark as read
    });
    
    fetch.on('message', function(msg, seqno) {
        let buffer = '';
        let messageUid = null;
        let skipProcessing = false;
        let bodyProcessed = false;
        let attributesReceived = false;
        
        // Get UID to prevent duplicate processing
        msg.once('attributes', function(attrs) {
            messageUid = attrs.uid;
            attributesReceived = true;
            log.debug({ uid: messageUid, seqno }, 'Received attributes');
            
            // Only check if already processed, don't mark immediately
            if (messageUid && PROCESSED_MESSAGES.has(messageUid)) {
                log.debug({ uid: messageUid, seqno }, 'Message UID already processed, skipping entire message');
                skipProcessing = true;
                return; // Return directly, do not continue processing
            }
            log.debug({ uid: messageUid, seqno }, 'Message UID ready for processing');
            
            // If body is processed, can now parse email
            if (bodyProcessed && !skipProcessing) {
                processEmailBuffer(buffer, messageUid, seqno);
            }
        });
        
        msg.on('body', function(stream, info) {
            stream.on('data', function(chunk) {
                buffer += chunk.toString('utf8');
            });
            
            stream.once('end', function() {
                bodyProcessed = true;
                log.debug({ uid: messageUid, seqno, bufferLength: buffer.length, attributesReceived }, 'Body stream ended');
                
                // If attributes received and not marked to skip, can now parse email
                if (attributesReceived && !skipProcessing) {
                    processEmailBuffer(buffer, messageUid, seqno);
                }
            });
        });
        
        // Separated email processing function
        function processEmailBuffer(buffer, uid, seqno) {
            if (buffer.length > 0 && uid) {
                log.debug({ uid, seqno }, 'Starting email parsing');
                simpleParser(buffer, function(err, parsed) {
                    if (err) {
                        log.error({ error: err.message, seqno, uid }, 'Failed to parse email');
                        PROCESSED_MESSAGES.delete(uid);
                    } else {
                        log.debug({ uid, seqno }, 'Email parsed successfully, calling handleMailMessage');
                        parsed.uid = uid;
                        handleMailMessage(parsed);
                    }
                });
            } else {
                log.debug({ uid, seqno, bufferLength: buffer.length }, 'Skipping email - no buffer or uid');
            }
        }
        
        msg.once('error', function(err) {
            log.error({ error: err.message, seqno, uid: messageUid }, 'Error fetching message');
        });
    });
    
    fetch.once('error', function(err) {
        log.error({ error: err.message }, 'Error fetching emails');
    });
    
    fetch.once('end', function() {
        log.debug('Email fetch completed');
    });
}

// Check if email is system-sent
async function isSystemSentEmail(messageId) {
    if (!messageId || !existsSync(SENT_MESSAGES_PATH)) {
        return false;
    }
    
    try {
        const sentMessages = JSON.parse(readFileSync(SENT_MESSAGES_PATH, 'utf8'));
        return sentMessages.messages.some(msg => msg.messageId === messageId);
    } catch (error) {
        log.error({ error }, 'Error reading sent messages');
        return false;
    }
}

// Remove email from sent messages tracking
async function removeFromSentMessages(messageId) {
    if (!existsSync(SENT_MESSAGES_PATH)) {
        return;
    }
    
    try {
        const sentMessages = JSON.parse(readFileSync(SENT_MESSAGES_PATH, 'utf8'));
        sentMessages.messages = sentMessages.messages.filter(msg => msg.messageId !== messageId);
        
        // Also clean up old messages (older than 24 hours)
        const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
        sentMessages.messages = sentMessages.messages.filter(msg => {
            return new Date(msg.sentAt) > oneDayAgo;
        });
        
        writeFileSync(SENT_MESSAGES_PATH, JSON.stringify(sentMessages, null, 2));
        log.debug({ messageId }, 'Removed message from sent tracking');
    } catch (error) {
        log.error({ error }, 'Error removing from sent messages');
    }
}

// Start service
if (require.main === module) {
    startImap();
}

module.exports = {
    startImap,
    handleMailMessage,
    extractTokenFromSubject,
    cleanEmailText
};