-- Corrective migration for scoped self-referencing FK on medrecords_reporting_configs.superseded_by_id
-- Requires MySQL REFERENCES privilege on pms_db (execute manually via phpMyAdmin if sibssoftdev lacks REFERENCES).
ALTER TABLE `pms_db`.`medrecords_reporting_configs`
  ADD KEY `ix_mr_cfg_superseded_by` (`account_id`, `source_tenant`, `superseded_by_id`),
  ADD CONSTRAINT `fk_mr_cfg_superseded_by`
    FOREIGN KEY (`account_id`, `source_tenant`, `superseded_by_id`)
    REFERENCES `pms_db`.`medrecords_reporting_configs` (`account_id`, `source_tenant`, `id`)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT;
