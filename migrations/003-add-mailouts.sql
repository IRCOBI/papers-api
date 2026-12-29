-- Migration: Add mailouts table
-- Date: 2026-12-29
-- Purpose: Keep every email until the mail server has taken it
--
-- In December 2026 the mail server could not be reached from most Cloud Run instances,
-- and about 500 emails were lost because they were only ever held in memory.
-- See models/mailouts.js and lib/outbox.js.
--
-- WHEN TO RUN THIS:
-- In production Cloud SQL, before deploying the code that uses it. (Without the table the
-- code still sends emails, but can't keep the ones that fail.)
--
-- HOW TO RUN: see README.md in this directory
--
-- SAFETY: only adds a table, and is safe to run more than once
-- ============================================================================

CREATE TABLE IF NOT EXISTS `mailouts` (
  `id` int NOT NULL AUTO_INCREMENT,
  `dt` datetime NOT NULL,
  `toemail` text NOT NULL,
  `bccemail` text,
  `subject` text NOT NULL,
  `body` mediumtext NOT NULL,
  `status` enum('waiting','sent','failed','expired') NOT NULL DEFAULT 'waiting',
  `expires` datetime DEFAULT NULL,
  `claimeduntil` datetime DEFAULT NULL,
  `attempts` int NOT NULL DEFAULT '0',
  `lasterror` text,
  `sentdt` datetime DEFAULT NULL,
  `createdAt` datetime NOT NULL,
  `updatedAt` datetime NOT NULL,
  PRIMARY KEY (`id`),
  KEY `mailouts_status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;

DESCRIBE `mailouts`;
