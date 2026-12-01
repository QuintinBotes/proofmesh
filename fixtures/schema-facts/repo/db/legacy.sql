-- MySQL habits: backtick names, table keys, CHANGE, a trigger with a BEGIN ... END body, DROP of two tables.
/* a block comment; with a semicolon */
CREATE TABLE IF NOT EXISTS `legacy`.`audit_log` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `payload` TEXT,
  `created` DATETIME NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_audit_created` (`created`),
  KEY `ix_audit_payload` (`payload`(32))
) ENGINE=InnoDB;

ALTER TABLE legacy.audit_log CHANGE COLUMN payload body MEDIUMTEXT NOT NULL;
ALTER TABLE legacy.audit_log ADD COLUMN actor VARCHAR(40), DROP COLUMN created;

CREATE TRIGGER legacy.trg_audit_stamp BEFORE INSERT ON legacy.audit_log
FOR EACH ROW
BEGIN
  SET NEW.actor = 'system';
END;

CREATE TABLE legacy.scratch_a (id INT);
CREATE TABLE legacy.scratch_b (id INT);
DROP TABLE IF EXISTS legacy.scratch_a, legacy.scratch_b;
