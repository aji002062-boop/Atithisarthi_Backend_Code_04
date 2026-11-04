-- Read-only captured-payment/order source authority. No provider or customer rows.
-- Only the exact previously catalogued finalizer body is returned, <=32KiB;
-- changed/unknown bodies remain NULL. No finalizer, webhook or sender is invoked.
-- Preserve provider/merchant/credential/amount/currency/capture proof before the
-- existing service-only finalizer. Paid callbacks reuse the initial order card;
-- a NULL shared floor and a zero below-floor count do not resolve future cutover.
-- Optional staff schema presence is catalog-only, not control-state acceptance.
begin transaction isolation level repeatable read read only;
set local lock_timeout='2s';
set local statement_timeout='15s';
with
names(name) as (values('hotels'),('notification_events'),('orders'),('payment_intents'),('payment_attempts')),
roles(name) as (values('anon'),('authenticated'),('service_role'),('app_tenant_runtime'),('app_tenant_rpc_owner')),
expected_columns(table_name,name,position,typ,not_null,default_present,default_md5) as (values
  ('hotels','id',1,'bigint',true,true,'d3004cc9dbc09fac3a0e3044dbb44c28'),
  ('hotels','slug',2,'text',true,false,null),
  ('hotels','name',3,'text',true,false,null),
  ('hotels','whatsapp_number',4,'text',false,false,null),
  ('hotels','upi_id',5,'text',false,false,null),
  ('hotels','gst_percent',6,'numeric',false,true,'e4da3b7fbbce2345d7772b0674a318d5'),
  ('hotels','created_at',7,'timestamp with time zone',false,true,'75230039beb12ce952f24927f2bfa2f2'),
  ('hotels','primary_domain',8,'text',false,false,null),
  ('hotels','subdomain',9,'text',false,false,null),
  ('hotels','is_active',10,'boolean',false,true,'b326b5062b2f0e69046810717534cb09'),
  ('hotels','tenant_id',11,'uuid',true,false,null),
  ('notification_events','id',1,'bigint',true,false,null),
  ('notification_events','hotel_slug',2,'text',false,false,null),
  ('notification_events','source_type',3,'text',true,false,null),
  ('notification_events','source_id',4,'text',true,false,null),
  ('notification_events','event_type',5,'text',true,false,null),
  ('notification_events','delivery_channel',6,'text',true,true,'c39196b6ca750c9b4e300929e332de2c'),
  ('notification_events','status',7,'text',true,true,'3d0c12821e68f0fc31291c72ad568aa9'),
  ('notification_events','payload',8,'jsonb',true,true,'f3db357cf4f4a03883484fa3281a056c'),
  ('notification_events','error_message',9,'text',false,false,null),
  ('notification_events','processed_at',10,'timestamp with time zone',false,false,null),
  ('notification_events','created_at',11,'timestamp with time zone',true,true,'75230039beb12ce952f24927f2bfa2f2'),
  ('notification_events','updated_at',12,'timestamp with time zone',true,true,'75230039beb12ce952f24927f2bfa2f2'),
  ('notification_events','retry_count',13,'integer',true,true,'cfcd208495d565ef66e7dff9f98764da'),
  ('notification_events','last_retry_at',14,'timestamp with time zone',false,false,null),
  ('notification_events','dedupe_key',15,'text',false,false,null),
  ('notification_events','tenant_id',16,'uuid',true,false,null),
  ('notification_events','property_id',17,'bigint',true,false,null),
  ('orders','id',1,'bigint',true,true,'083f340f21d1652a282634cc399c3e1c'),
  ('orders','hotel_name',2,'text',true,false,null),
  ('orders','customer_name',3,'text',true,false,null),
  ('orders','customer_phone',4,'text',true,false,null),
  ('orders','customer_address',5,'text',false,false,null),
  ('orders','payment_method',6,'text',false,true,'c3f343c2b2128826c115fc56b08cfdd6'),
  ('orders','note',7,'text',false,false,null),
  ('orders','items',8,'jsonb',true,true,'8b4b2df56ad0773943ef9179742da01b'),
  ('orders','totals',9,'jsonb',true,true,'f3db357cf4f4a03883484fa3281a056c'),
  ('orders','whatsapp_message',10,'text',false,false,null),
  ('orders','status',11,'text',false,true,'8faca220ef65304f0a02de2c1f777d86'),
  ('orders','created_at',12,'timestamp with time zone',false,true,'75230039beb12ce952f24927f2bfa2f2'),
  ('orders','hotel_slug',13,'text',false,false,null),
  ('orders','order_type',14,'text',false,false,null),
  ('orders','table_number',15,'text',false,false,null),
  ('orders','order_source',16,'text',false,false,null),
  ('orders','payment_status',17,'text',false,false,null),
  ('orders','billing_status',18,'text',false,false,null),
  ('orders','bill_number',19,'text',false,false,null),
  ('orders','billed_at',20,'timestamp with time zone',false,false,null),
  ('orders','paid_at',21,'timestamp with time zone',false,false,null),
  ('orders','payment_gateway',22,'text',false,false,null),
  ('orders','gateway_order_id',23,'text',false,false,null),
  ('orders','gateway_payment_id',24,'text',false,false,null),
  ('orders','gateway_signature',25,'text',false,false,null),
  ('orders','gateway_status',26,'text',false,false,null),
  ('orders','payment_verified_at',27,'timestamp with time zone',false,false,null),
  ('orders','payment_amount',28,'numeric(12,2)',false,false,null),
  ('orders','payment_currency',29,'text',false,false,null),
  ('orders','payment_error',30,'text',false,false,null),
  ('orders','payment_metadata',31,'jsonb',false,false,null),
  ('orders','gateway_transfer_id',32,'text',false,false,null),
  ('orders','gateway_transfer_status',33,'text',false,false,null),
  ('orders','gateway_settlement_status',34,'text',false,false,null),
  ('orders','gateway_transfer_error',35,'text',false,false,null),
  ('orders','tracking_token',36,'text',false,false,null),
  ('orders','tracking_token_created_at',37,'timestamp with time zone',false,false,null),
  ('orders','parent_order_id',38,'text',false,false,null),
  ('orders','order_group_id',39,'text',false,false,null),
  ('orders','order_entry_type',40,'text',false,false,null),
  ('orders','order_sequence_label',41,'text',false,false,null),
  ('orders','addon_sequence',42,'integer',false,false,null),
  ('orders','created_by_staff_id',43,'bigint',false,false,null),
  ('orders','kitchen_status',44,'text',false,false,null),
  ('orders','room_id',45,'bigint',false,false,null),
  ('orders','room_booking_id',46,'bigint',false,false,null),
  ('orders','room_number',47,'text',false,false,null),
  ('orders','room_service_guest_name',48,'text',false,false,null),
  ('orders','room_service_charge_to_room',49,'boolean',false,true,'68934a3e9455fa72420237eb05902327'),
  ('orders','restaurant_table_id',51,'bigint',false,false,null),
  ('orders','order_version',52,'bigint',true,true,'c4ca4238a0b923820dcc509a6f75849b'),
  ('orders','last_item_added_at',53,'timestamp with time zone',false,false,null),
  ('orders','tenant_id',54,'uuid',true,false,null),
  ('orders','property_id',55,'bigint',true,false,null),
  ('orders','creation_idempotency_scope',56,'text',false,false,null),
  ('orders','creation_idempotency_key',57,'text',false,false,null),
  ('orders','creation_request_fingerprint',58,'text',false,false,null),
  ('orders','billing_idempotency_key',59,'text',false,false,null),
  ('orders','billing_request_fingerprint',60,'text',false,false,null),
  ('orders','financial_snapshot_version',61,'integer',false,false,null),
  ('orders','billing_idempotency_scope',62,'text',false,false,null),
  ('payment_attempts','id',1,'uuid',true,true,'f3b72bb359a50b640590970a2ab8e514'),
  ('payment_attempts','payment_intent_id',2,'uuid',true,false,null),
  ('payment_attempts','provider',3,'text',true,false,null),
  ('payment_attempts','merchant_ref',4,'text',true,false,null),
  ('payment_attempts','provider_order_id',5,'text',false,false,null),
  ('payment_attempts','provider_payment_id',6,'text',false,false,null),
  ('payment_attempts','provider_status',7,'text',false,false,null),
  ('payment_attempts','amount_minor',8,'bigint',false,false,null),
  ('payment_attempts','currency',9,'text',false,false,null),
  ('payment_attempts','evidence_source',10,'text',true,false,null),
  ('payment_attempts','evidence_digest',11,'text',false,false,null),
  ('payment_attempts','accepted',12,'boolean',true,true,'68934a3e9455fa72420237eb05902327'),
  ('payment_attempts','rejection_code',13,'text',false,false,null),
  ('payment_attempts','created_at',14,'timestamp with time zone',true,true,'75230039beb12ce952f24927f2bfa2f2'),
  ('payment_attempts','tenant_id',15,'uuid',true,false,null),
  ('payment_attempts','property_id',16,'bigint',true,false,null),
  ('payment_attempts','credential_ref',17,'text',true,false,null),
  ('payment_intents','id',1,'uuid',true,true,'f3b72bb359a50b640590970a2ab8e514'),
  ('payment_intents','hotel_slug',2,'text',true,false,null),
  ('payment_intents','operation',3,'text',true,true,'70be6b156695176c8fc4c843f05e8137'),
  ('payment_intents','business_order_id',4,'text',false,false,null),
  ('payment_intents','provider',5,'text',true,false,null),
  ('payment_intents','merchant_ref',6,'text',true,false,null),
  ('payment_intents','credential_ref',7,'text',true,false,null),
  ('payment_intents','expected_amount_minor',8,'bigint',true,false,null),
  ('payment_intents','currency',9,'text',true,false,null),
  ('payment_intents','status',10,'text',true,true,'331dea3103a5214ba18b77ab6f7257bd'),
  ('payment_intents','idempotency_key',11,'text',true,false,null),
  ('payment_intents','request_digest',12,'text',true,false,null),
  ('payment_intents','provider_order_id',13,'text',false,false,null),
  ('payment_intents','provider_payment_id',14,'text',false,false,null),
  ('payment_intents','provider_status',15,'text',false,false,null),
  ('payment_intents','requires_reconciliation',16,'boolean',true,true,'68934a3e9455fa72420237eb05902327'),
  ('payment_intents','provider_creation_started_at',17,'timestamp with time zone',false,false,null),
  ('payment_intents','provider_order_attached_at',18,'timestamp with time zone',false,false,null),
  ('payment_intents','paid_at',19,'timestamp with time zone',false,false,null),
  ('payment_intents','last_error_code',20,'text',false,false,null),
  ('payment_intents','last_error_message',21,'text',false,false,null),
  ('payment_intents','context',22,'jsonb',true,true,'f3db357cf4f4a03883484fa3281a056c'),
  ('payment_intents','version',23,'bigint',true,true,'c4ca4238a0b923820dcc509a6f75849b'),
  ('payment_intents','created_at',24,'timestamp with time zone',true,true,'75230039beb12ce952f24927f2bfa2f2'),
  ('payment_intents','updated_at',25,'timestamp with time zone',true,true,'75230039beb12ce952f24927f2bfa2f2'),
  ('payment_intents','tenant_id',26,'uuid',true,false,null),
  ('payment_intents','property_id',27,'bigint',true,false,null),
  ('payment_intents','gateway_account_id',28,'uuid',false,false,null)),
expected_constraints(table_name,name,validated,definition_md5) as (values
  ('hotels','hotels_pkey',true,'4c6419b3704337bbfe50f018842a9ad3'),
  ('hotels','hotels_slug_key',true,'687397275d0e852fb2a4b50394adffee'),
  ('hotels','hotels_tenant_id_fkey_task3',true,'6bc5605bc6f2c53295b34a4f4ca4bcf0'),
  ('notification_events','notification_events_event_type_check',true,'d4ca3551981f95d8193d165c2a517dd8'),
  ('notification_events','notification_events_pkey',true,'4c6419b3704337bbfe50f018842a9ad3'),
  ('notification_events','notification_events_retry_count_check',true,'9bf8a7dd55f4cb42f9ff6b3aecd3e202'),
  ('notification_events','notification_events_source_type_check',true,'68ce93c8187885b90bd3da3158b1996e'),
  ('notification_events','notification_events_status_check',true,'1f4fcf04f4036e80c21c6fc992556b93'),
  ('notification_events','task3c_owner_fk_7161fe7edec6',true,'dc17babc02f046e599ef58d04356de3c'),
  ('notification_events','task3c_owner_pair_ck_7161fe7edec6',true,'b11690e7a2e075510b1f85a8418c896e'),
  ('orders','orders_pkey',true,'4c6419b3704337bbfe50f018842a9ad3'),
  ('orders','orders_restaurant_table_id_fkey',true,'cb34ffaffa13fb950c7f35c0d473faf9'),
  ('orders','orders_room_booking_id_fkey',true,'6425131945d0af202737fc53b33d987b'),
  ('orders','orders_room_id_fkey',true,'13817a279b0ccf791cf6fd061ad17b3c'),
  ('orders','task3c_owner_fk_12c500ed0b78',true,'dc17babc02f046e599ef58d04356de3c'),
  ('orders','task3c_owner_pair_ck_12c500ed0b78',true,'b11690e7a2e075510b1f85a8418c896e'),
  ('orders','task3c_parent_fk_359ee2def396',true,'22f6ac083eb6a4e66da150592bc0dedb'),
  ('orders','task3c_parent_fk_37072f81fb63',true,'22d6d1282e8a2be8e979be22aab2a43f'),
  ('orders','task3c_parent_fk_642d84a2a748',true,'7a72d30f7d8b076032a04093762d0417'),
  ('orders','task6_orders_billing_idempotency_scope_ck',false,'83d9023da81a2ad02f499594e3770744'),
  ('orders','task6_orders_billing_idempotency_shape_ck',false,'186132e5557e5c31aef3a0bdd8928144'),
  ('orders','task6_orders_creation_idempotency_shape_ck',false,'72d276425a05b0c072ed16f98bea7c69'),
  ('orders','task6_orders_financial_snapshot_version_ck',false,'c5f2478e9e946a53e659547fae7ca1f4'),
  ('payment_attempts','payment_attempts_payment_evidence_unique',true,'e51aeb6025162c49c8cca2d3f7337411'),
  ('payment_attempts','payment_attempts_payment_intent_id_fkey',true,'6f78a289b519138a05391af6e1276a67'),
  ('payment_attempts','payment_attempts_pkey',true,'4c6419b3704337bbfe50f018842a9ad3'),
  ('payment_attempts','task3c_payment_attempt_intent_owner_fk',true,'fe7db59337dc03214a8f83eb318b2bcc'),
  ('payment_attempts','task5_payment_attempt_intent_binding_fk',true,'4f1eec88d0ef67f69083e0061deb2360'),
  ('payment_intents','payment_intents_currency_check',true,'26dd1276d2a95fceeb9490d2b43a9ded'),
  ('payment_intents','payment_intents_expected_amount_minor_check',true,'dbad7ef66376c85659fb14b09426a17b'),
  ('payment_intents','payment_intents_idempotency_unique',true,'7fd2600f01bd642c8cf99c7ef23411f2'),
  ('payment_intents','payment_intents_pkey',true,'4c6419b3704337bbfe50f018842a9ad3'),
  ('payment_intents','payment_intents_provider_order_unique',true,'72ea05080761121b870d760b0d18d98f'),
  ('payment_intents','payment_intents_provider_payment_unique',true,'8a4eaf6113888c11498a8102fdc8747c'),
  ('payment_intents','payment_intents_request_digest_check',true,'052bc5d466fe49c779cfe82de70d5fac'),
  ('payment_intents','payment_intents_status_check',true,'c2b2859bd5ff7bed22e4bc5e84fe547a'),
  ('payment_intents','task3c_owner_fk_c2456e6ce3d3',true,'dc17babc02f046e599ef58d04356de3c'),
  ('payment_intents','task3c_owner_pair_ck_c2456e6ce3d3',true,'b11690e7a2e075510b1f85a8418c896e'),
  ('payment_intents','task5_payment_intent_account_fk',true,'75efee7d0921086a911dd787878327c9'),
  ('payment_intents','task5_payment_intent_credential_fk',true,'6c1e6595c9fbc1884017458815c45ddf'),
  ('payment_intents','task5_payment_intent_gateway_binding_ck',true,'86ebcbdfe4ddc3ad0df29dc50157d9ce')),
expected_indices(name,table_name,is_unique,is_primary,ready,valid,definition_md5,predicate_md5) as (values
  ('public.hotels_pkey','hotels',true,true,true,true,'f7780ba22f94ef90aea0f42b7ca33856',null),
  ('public.hotels_slug_key','hotels',true,false,true,true,'ae6003fb719cd363550d7cc26dbdd461',null),
  ('public.hotels_tenant_id_id_uidx','hotels',true,false,true,true,'1c9c4c1b7a4f6110b1c27ef6e35aee4b',null),
  ('public.hotels_tenant_id_idx','hotels',false,false,true,true,'66f9498723889b4cbf4fccdb0394b232',null),
  ('public.idx_notification_events_hotel_created_at','notification_events',false,false,true,true,'d7cd313688c6746f81d526a2a8e1404a',null),
  ('public.idx_notification_events_hotel_dedupe','notification_events',true,false,true,true,'241b8639c7480f7c54b711fc02688fcb','a21cfb1b90ac32805bb017ecc4ed502e'),
  ('public.idx_notification_events_hotel_id_desc','notification_events',false,false,true,true,'391c6f57242a3e2e1b646685843f7307',null),
  ('public.idx_notification_events_source','notification_events',false,false,true,true,'afdec7c4dfd7c0c76c9ea45e0980b115',null),
  ('public.idx_notification_events_status_created_at','notification_events',false,false,true,true,'13f75266d935944d4585c56126646d4a',null),
  ('public.idx_orders_gateway_order_id','orders',false,false,true,true,'8147ed5d4d42ec42b947dcb49c8bde05','ab2f11cd8603395c5985f90a6c486960'),
  ('public.idx_orders_gateway_order_id_unique','orders',true,false,true,true,'a146cc646bae45169409a6b6afb544c0','ab2f11cd8603395c5985f90a6c486960'),
  ('public.idx_orders_gateway_payment_id','orders',false,false,true,true,'6463f15877438e1b5c2b486100d57d69','309a679a7c9a2790b883f0bdf9402d64'),
  ('public.idx_orders_gateway_payment_id_unique','orders',true,false,true,true,'21859c03482c73a7659b8cf92fdac5bf','309a679a7c9a2790b883f0bdf9402d64'),
  ('public.idx_orders_gateway_transfer_id','orders',false,false,true,true,'f0c2698ae74b331bba4c92c48d0aeb6a','8e784a8ee711e83ad524cb11925b70e6'),
  ('public.idx_orders_hotel_active_table','orders',false,false,true,true,'a8c0a774d6fea69c1702b7754cf294dd','073072af36d2a2e9392b1ae52ba0c929'),
  ('public.idx_orders_hotel_active_table_version','orders',false,false,true,true,'a5090c24e898e4d02d25ff54a4a0c369','44d006de4ab6055289e6280b2fd1bf6a'),
  ('public.idx_orders_hotel_billing_payment_created','orders',false,false,true,true,'010d88883271443a4276a73fedf5476b',null),
  ('public.idx_orders_hotel_created_by_staff','orders',false,false,true,true,'4186e97c125b2ebf27aa90e9132c427a','1f3493cfcdaa331da42f3a960ad7d363'),
  ('public.idx_orders_hotel_created_desc','orders',false,false,true,true,'0e43efc276421405df171733c86b6169',null),
  ('public.idx_orders_hotel_kds_open','orders',false,false,true,true,'b3ab663146310107e18e4ffe1cda9d07','abd6698868b2ab5644a0699dc1537127'),
  ('public.idx_orders_hotel_order_group','orders',false,false,true,true,'8a3a950996952bd50b8fea6fcf10083f','e7793a921197664cb3259b02a8aa10ff'),
  ('public.idx_orders_hotel_parent_order','orders',false,false,true,true,'5433484dd17236a1da8a03f06bbc9482','09b730fda9f7b5a93236b845413c3317'),
  ('public.idx_orders_hotel_restaurant_table','orders',false,false,true,true,'b027a5bbb22a5a26309023f26a1d8036',null),
  ('public.idx_orders_hotel_room_service_booking','orders',false,false,true,true,'50c20298d6ea51bfb36de2b0cbc52799','3868d1516597d783a51c9e73f54a2c49'),
  ('public.idx_orders_hotel_room_service_room','orders',false,false,true,true,'f82720fbb6b898ad3b33eb4974903c3f','1bc41097acaca4fa9832be28dbaa7562'),
  ('public.idx_orders_hotel_room_service_source','orders',false,false,true,true,'45b57308762fc63d09b3d61c83aaeee9','16c10bc5143821e9e40cab3f073f8d1f'),
  ('public.idx_orders_hotel_slug_billing_status','orders',false,false,true,true,'774807fb28c407bab7e32ccf0b6c96d9','ef24f31b806d7fb7a068249c65687c6a'),
  ('public.idx_orders_hotel_slug_created_at','orders',false,false,true,true,'386f85b9e8ba3b60cdfa37072ec2aeea',null),
  ('public.idx_orders_hotel_slug_gateway_status','orders',false,false,true,true,'e7251d23e6c4d5bfdb8cc6528b01909e','f9f57f70a162a197cfcf8b073b365668'),
  ('public.idx_orders_hotel_slug_gateway_transfer_status','orders',false,false,true,true,'6ac55190da2d2382e9b073e99687b7fb','f1860382c75567891b85d14a947e7181'),
  ('public.idx_orders_hotel_slug_kitchen_status','orders',false,false,true,true,'ab712e7d20c8fc01948df308ab484310','24d3d6e163519bd45ff5b4e7d2a5780b'),
  ('public.idx_orders_hotel_slug_payment_gateway','orders',false,false,true,true,'940274d8c84eb37406d0824363e6ff43','6079b36d1566c3715e4340a1052aee44'),
  ('public.idx_orders_hotel_slug_payment_status','orders',false,false,true,true,'f18ff7d46c46303ae84691ef65cc9ffd','179af607a404b81b3e572e4e3e296536'),
  ('public.idx_orders_hotel_slug_table_number','orders',false,false,true,true,'10ed3dfaa76e3365764c447626a58dad','993d48e12b494fcb27492284f185db13'),
  ('public.idx_orders_hotel_source_created_desc','orders',false,false,true,true,'4f9b9cb47ad9c2ecb6496385d7372850',null),
  ('public.idx_orders_kds_active_hotel_status_created','orders',false,false,true,true,'6e8f3bf586cc95cb837210252b1aca03','e0011efc5ce8c2f2a7f03c6da127b185'),
  ('public.idx_payment_attempts_intent_created','payment_attempts',false,false,true,true,'0142a6951d38098ba3f1ebe13832a691',null),
  ('public.idx_payment_intents_business_order','payment_intents',false,false,true,true,'669cd9173bd51846bce988ffc023778d','ab8cbbc9ab91d9cbed31f84cddd51331'),
  ('public.idx_payment_intents_reconciliation','payment_intents',false,false,true,true,'3b555683475673424e24f2a19f317703','2fc0960f75343a4f6b51232a24faf959'),
  ('public.notification_events_dedupe_idx','notification_events',true,false,true,true,'9a5aad000f7e2f03977a82435b20a1b2',null),
  ('public.notification_events_hotel_created_idx','notification_events',false,false,true,true,'adca00f3062070177ffab4e172f5a030',null),
  ('public.notification_events_pkey','notification_events',true,true,true,true,'475468be0b0fada590f35df40b947f69',null),
  ('public.notification_events_status_created_idx','notification_events',false,false,true,true,'5770d0c222e2ed39b333b7e56d6082f3',null),
  ('public.orders_pkey','orders',true,true,true,true,'1e861b2316e46c7c69d0d3b4f87ca0f0',null),
  ('public.orders_tracking_lookup_idx','orders',false,false,true,true,'98aaac07c275452605bf7ca1bfcd65a7','65d1fd815c99e9bafcec5933304bf1fc'),
  ('public.orders_tracking_token_unique_idx','orders',true,false,true,true,'93587b3a6e85a908f47024a7e0eb156a','65d1fd815c99e9bafcec5933304bf1fc'),
  ('public.payment_attempts_payment_evidence_unique','payment_attempts',true,false,true,true,'ab6f7e85bb558abeb1f9a70b9e4f7e76',null),
  ('public.payment_attempts_pkey','payment_attempts',true,true,true,true,'92c94000bccf200e20091a4f253ceb0d',null),
  ('public.payment_intents_idempotency_unique','payment_intents',true,false,true,true,'675f25e21cd02663912c9f340c017986',null),
  ('public.payment_intents_pkey','payment_intents',true,true,true,true,'1b9a19c33fbeb6079df7b2d7923c5116',null),
  ('public.payment_intents_provider_order_unique','payment_intents',true,false,true,true,'0f04fceaf7e971df433a39efd3e3d32b',null),
  ('public.payment_intents_provider_payment_unique','payment_intents',true,false,true,true,'70198c44f71ce6c7c283a85a643c6fcd',null),
  ('public.task3c_owner_idx_12c500ed0b78','orders',false,false,true,true,'9ee1c6dda4dc6be200e2eac30ba51443',null),
  ('public.task3c_owner_idx_7161fe7edec6','notification_events',false,false,true,true,'cf6c97c1670ca5ea7197e67867c10bea',null),
  ('public.task3c_owner_idx_c2456e6ce3d3','payment_intents',false,false,true,true,'cb353a369618afe586d4f9b6ec2e1688',null),
  ('public.task3c_payment_intent_owner_id_uidx','payment_intents',true,false,true,true,'37d93309bb0111520f5173177aeec11f',null),
  ('public.task5_payment_intent_evidence_binding_uidx','payment_intents',true,false,true,true,'2c28646148016b0887924fb37e192120',null),
  ('public.task6_orders_billing_idempotency_uq','orders',true,false,true,true,'f5c19085f09dc7554b2853fbc3f07f9b','f0841907e032dbc62fb865862a4173e4'),
  ('public.task6_orders_creation_idempotency_uq','orders',true,false,true,true,'eeac33b99a87071cbb80128eb06df031','cfba60f4db923882796411dcd321870d'),
  ('public.task6_orders_financial_snapshot_version_idx','orders',false,false,true,true,'1d36da897a1af445b75d4ab57f2a7546','1a24a7f370681724c4c972891b306480')),
expected_triggers(table_name,name,function_signature,definition_md5) as (values
  ('notification_events','task3c_owner_trg_7161fe7edec6','task3c_apply_canonical_owner()','c9e264d3507ffa19ff192678d6094683'),
  ('orders','orders_00_sync_dine_in_terminal_lifecycle','sync_dine_in_order_terminal_lifecycle()','317d25a2d9250d6cffc71a02020b821c'),
  ('orders','orders_10_task6_state_finality_guard','task6_guard_order_state_and_finality()','04df54ef375a18a24aa135e63fea0661'),
  ('orders','orders_11_task6_finalized_operational_guard','task6_guard_finalized_order_operational_state()','af6ea21ddf1766b2bd8cd71c638191ea'),
  ('orders','orders_one_active_root_dine_in_table_guard','enforce_one_active_root_dine_in_order()','cb83924173c1ed31687b84ec791ac692'),
  ('orders','orders_validate_room_service_booking_link','validate_room_service_booking_link()','afdc22aec59fadf71c854dd590b86f59'),
  ('orders','task3c_owner_trg_12c500ed0b78','task3c_apply_canonical_owner()','f8d83c478eaffecd31d8e857f48c0f97'),
  ('orders','trg_orders_notification_event','record_operational_notification_event()','fe515959ff76ce7d9b486ee48b5abcf8'),
  ('payment_attempts','task3c_payment_attempt_owner_trg','task3c_inherit_payment_owner()','98043b8ad71965787b37ad867e9868a2'),
  ('payment_attempts','task5_payment_attempt_credential_trg','task5_inherit_payment_attempt_credential()','538f39f273c20466bf7537772837f6d4'),
  ('payment_intents','task3c_owner_trg_c2456e6ce3d3','task3c_apply_canonical_owner()','2494b232ed18c73200fc3c9163192b07'),
  ('payment_intents','task5_payment_intent_gateway_binding_trg','task5_guard_payment_intent_gateway_binding()','a5f509dd7372e0e206ad5a2a0f13f3d3')),
expected_functions(signature,owner,security_definer,search_path,definition_md5) as (values
  ('enforce_one_active_root_dine_in_order()','postgres',false,'public, pg_temp','1b76845bf72ed4e9b6f948f1bbe8c2c1'),
  ('finalize_captured_payment(uuid,text,text,text,text,bigint,text,text,text,text)','postgres',true,'public, pg_temp','43d7d6822f8e0f55764319a6326d60c0'),
  ('record_operational_notification_event()','postgres',true,'public','a04b5200a7fcf2adc64bf93af3a4fb56'),
  ('sync_dine_in_order_terminal_lifecycle()','postgres',false,'public, pg_temp','c074df94f4a2725388852211bfa50a70'),
  ('task3c_apply_canonical_owner()','postgres',true,'pg_catalog, public','f3bf8d131fc8632b18025478a551816e'),
  ('task3c_inherit_payment_owner()','postgres',true,'pg_catalog, public','a39085285cc92dfe82f9e11d5d121f11'),
  ('task5_guard_payment_intent_gateway_binding()','app_tenant_rpc_owner',true,'pg_catalog, public','71064926b2d0e722725144b806400875'),
  ('task5_inherit_payment_attempt_credential()','postgres',false,'pg_catalog, public','7d1ede111a10c82b1bbad948d9361525'),
  ('task6_guard_finalized_order_operational_state()','app_tenant_rpc_owner',false,'pg_catalog, public','4e371d367c940c8c13c841495a9246da'),
  ('task6_guard_order_state_and_finality()','app_tenant_rpc_owner',false,'pg_catalog, public','38a32edacfe163247a8f8d9b578457ee'),
  ('validate_room_service_booking_link()','postgres',false,'public, pg_temp','895dd733849d36ca0bf28638fd31b5b5')),
expected_function_roles(signature,role_name,can_execute) as (values
  ('enforce_one_active_root_dine_in_order()','anon',false),
  ('enforce_one_active_root_dine_in_order()','authenticated',false),
  ('enforce_one_active_root_dine_in_order()','service_role',true),
  ('enforce_one_active_root_dine_in_order()','app_tenant_runtime',false),
  ('enforce_one_active_root_dine_in_order()','app_tenant_rpc_owner',true),
  ('finalize_captured_payment(uuid,text,text,text,text,bigint,text,text,text,text)','anon',false),
  ('finalize_captured_payment(uuid,text,text,text,text,bigint,text,text,text,text)','authenticated',false),
  ('finalize_captured_payment(uuid,text,text,text,text,bigint,text,text,text,text)','service_role',true),
  ('finalize_captured_payment(uuid,text,text,text,text,bigint,text,text,text,text)','app_tenant_runtime',false),
  ('finalize_captured_payment(uuid,text,text,text,text,bigint,text,text,text,text)','app_tenant_rpc_owner',false),
  ('record_operational_notification_event()','anon',false),
  ('record_operational_notification_event()','authenticated',false),
  ('record_operational_notification_event()','service_role',true),
  ('record_operational_notification_event()','app_tenant_runtime',false),
  ('record_operational_notification_event()','app_tenant_rpc_owner',false),
  ('sync_dine_in_order_terminal_lifecycle()','anon',false),
  ('sync_dine_in_order_terminal_lifecycle()','authenticated',false),
  ('sync_dine_in_order_terminal_lifecycle()','service_role',true),
  ('sync_dine_in_order_terminal_lifecycle()','app_tenant_runtime',false),
  ('sync_dine_in_order_terminal_lifecycle()','app_tenant_rpc_owner',true),
  ('task3c_apply_canonical_owner()','anon',false),
  ('task3c_apply_canonical_owner()','authenticated',false),
  ('task3c_apply_canonical_owner()','service_role',true),
  ('task3c_apply_canonical_owner()','app_tenant_runtime',false),
  ('task3c_apply_canonical_owner()','app_tenant_rpc_owner',false),
  ('task3c_inherit_payment_owner()','anon',false),
  ('task3c_inherit_payment_owner()','authenticated',false),
  ('task3c_inherit_payment_owner()','service_role',true),
  ('task3c_inherit_payment_owner()','app_tenant_runtime',false),
  ('task3c_inherit_payment_owner()','app_tenant_rpc_owner',false),
  ('task5_guard_payment_intent_gateway_binding()','anon',false),
  ('task5_guard_payment_intent_gateway_binding()','authenticated',false),
  ('task5_guard_payment_intent_gateway_binding()','service_role',false),
  ('task5_guard_payment_intent_gateway_binding()','app_tenant_runtime',false),
  ('task5_guard_payment_intent_gateway_binding()','app_tenant_rpc_owner',true),
  ('task5_inherit_payment_attempt_credential()','anon',false),
  ('task5_inherit_payment_attempt_credential()','authenticated',false),
  ('task5_inherit_payment_attempt_credential()','service_role',true),
  ('task5_inherit_payment_attempt_credential()','app_tenant_runtime',false),
  ('task5_inherit_payment_attempt_credential()','app_tenant_rpc_owner',false),
  ('task6_guard_finalized_order_operational_state()','anon',false),
  ('task6_guard_finalized_order_operational_state()','authenticated',false),
  ('task6_guard_finalized_order_operational_state()','service_role',true),
  ('task6_guard_finalized_order_operational_state()','app_tenant_runtime',true),
  ('task6_guard_finalized_order_operational_state()','app_tenant_rpc_owner',true),
  ('task6_guard_order_state_and_finality()','anon',false),
  ('task6_guard_order_state_and_finality()','authenticated',false),
  ('task6_guard_order_state_and_finality()','service_role',true),
  ('task6_guard_order_state_and_finality()','app_tenant_runtime',true),
  ('task6_guard_order_state_and_finality()','app_tenant_rpc_owner',true),
  ('validate_room_service_booking_link()','anon',false),
  ('validate_room_service_booking_link()','authenticated',false),
  ('validate_room_service_booking_link()','service_role',true),
  ('validate_room_service_booking_link()','app_tenant_runtime',false),
  ('validate_room_service_booking_link()','app_tenant_rpc_owner',true)),
fmeta as materialized (
 select e.*,p.oid,p.prokind,p.prosecdef,p.proconfig,p.prorettype,p.pronargs,
  pg_get_userbyid(p.proowner) actual_owner,
  case when p.prokind='f' then pg_get_functiondef(p.oid) end definition
 from expected_functions e left join pg_proc p on p.oid=to_regprocedure('public.'||e.signature)
),
controls as (
 select 'shared'::text name,enabled,min_event_id,activated_at,schema_version,null::bigint source_floor
 from public.task7d_notification_worker_control where singleton
 union all select 'support',enabled,min_event_id,activated_at,schema_version,support_request_floor
 from public.task7d_support_notification_control where singleton
 union all select 'testimonial',enabled,min_event_id,activated_at,schema_version,testimonial_floor
 from public.task7d_testimonial_notification_control where singleton
),
linked_order_cards as (
 select distinct o.id order_id,n.id event_id,lower(coalesce(o.payment_status,'')) payment_status
 from public.orders o join public.payment_intents p on p.business_order_id=o.id::text
  and p.hotel_slug=o.hotel_slug and p.tenant_id=o.tenant_id and p.property_id=o.property_id
 join public.notification_events n on n.tenant_id=o.tenant_id and n.property_id=o.property_id and n.hotel_slug=o.hotel_slug
  and n.source_type='order' and n.source_id=o.id::text and n.event_type='order_created'
  and n.dedupe_key='order:'||o.id::text||':order_created:'
),
checks(name,passed) as (
 select 'five_business_relations_postgres_force_rls',not exists(
  select 1 from names n left join pg_class c on c.oid=to_regclass('public.'||n.name)
  where c.oid is null or pg_get_userbyid(c.relowner)<>'postgres' or not c.relrowsecurity or not c.relforcerowsecurity)
 union all select 'one_hundred_thirty_four_ordered_columns_and_defaults_match',
  (select count(*)=134 from names n join pg_attribute a on a.attrelid=to_regclass('public.'||n.name) where a.attnum>0 and not a.attisdropped)
  and not exists(select 1 from expected_columns e left join pg_attribute a on a.attrelid=to_regclass('public.'||e.table_name) and a.attname=e.name and not a.attisdropped
   left join pg_attrdef d on d.adrelid=a.attrelid and d.adnum=a.attnum
   where a.attnum is null or a.attnum<>e.position or format_type(a.atttypid,a.atttypmod)<>e.typ or a.attnotnull<>e.not_null
    or a.atthasdef<>e.default_present or md5(pg_get_expr(d.adbin,d.adrelid)) is distinct from e.default_md5)
 union all select 'forty_one_constraints_preserve_approved_not_valid_state',
  (select count(*)=41 from names n join pg_constraint c on c.conrelid=to_regclass('public.'||n.name))
  and not exists(select 1 from expected_constraints e left join pg_constraint c on c.conrelid=to_regclass('public.'||e.table_name) and c.conname=e.name
   where c.oid is null or c.convalidated<>e.validated or md5(pg_get_constraintdef(c.oid,true))<>e.definition_md5)
 union all select 'sixty_indexes_match',
  (select count(*)=60 from names n join pg_index i on i.indrelid=to_regclass('public.'||n.name))
  and not exists(select 1 from expected_indices e left join pg_index i on i.indexrelid=to_regclass(e.name)
   where i.indexrelid is null or i.indrelid<>to_regclass('public.'||e.table_name) or i.indisunique<>e.is_unique or i.indisprimary<>e.is_primary
    or i.indisready<>e.ready or i.indisvalid<>e.valid or md5(pg_get_indexdef(i.indexrelid))<>e.definition_md5
    or case when i.indpred is not null then md5(pg_get_expr(i.indpred,i.indrelid)) end is distinct from e.predicate_md5)
 union all select 'twelve_existing_triggers_match',
  (select count(*)=12 from names n join pg_trigger t on t.tgrelid=to_regclass('public.'||n.name) where not t.tgisinternal)
  and not exists(select 1 from expected_triggers e left join pg_trigger t on t.tgrelid=to_regclass('public.'||e.table_name) and t.tgname=e.name and not t.tgisinternal
   where t.oid is null or t.tgenabled<>'O' or t.tgfoid<>to_regprocedure('public.'||e.function_signature) or md5(pg_get_triggerdef(t.oid,true))<>e.definition_md5)
 union all select 'eleven_bound_routine_profiles_match',count(*)=11 and coalesce(bool_and(oid is not null and prokind='f'
  and actual_owner=owner and prosecdef=security_definer and proconfig=array['search_path='||search_path] and md5(definition)=definition_md5),false) from fmeta
 union all select 'payment_finalizer_known_body_signature_and_bound',count(*)=1 and coalesce(bool_and(oid is not null and prokind='f' and pronargs=10
  and prorettype='jsonb'::regtype and actual_owner='postgres' and prosecdef and proconfig=array['search_path=public, pg_temp']
  and md5(definition)='43d7d6822f8e0f55764319a6326d60c0' and octet_length(definition)<=32768),false) from fmeta where signature='finalize_captured_payment(uuid,text,text,text,text,bigint,text,text,text,text)'
 union all select 'payment_finalizer_execute_service_only',count(*)=5 and coalesce(bool_and(has_function_privilege(r.name,to_regprocedure('public.'||'finalize_captured_payment(uuid,text,text,text,text,bigint,text,text,text,text)'),'EXECUTE')=(r.name='service_role')),false) from roles r
 union all select 'tenant_roles_restricted_no_schema_create',count(*)=2 and coalesce(bool_and(not rolsuper and not rolbypassrls and not rolinherit
  and not rolcreatedb and not rolcreaterole and not rolreplication and (rolname<>'app_tenant_rpc_owner' or not rolcanlogin)
  and not has_schema_privilege(rolname,'public','CREATE')),false) from pg_roles where rolname in ('app_tenant_runtime','app_tenant_rpc_owner')
 union all select 'service_payment_authority_available',has_table_privilege('service_role','public.payment_intents','SELECT') and has_table_privilege('service_role','public.payment_intents','UPDATE')
  and has_table_privilege('service_role','public.payment_attempts','SELECT') and has_table_privilege('service_role','public.payment_attempts','INSERT') and has_table_privilege('service_role','public.orders','SELECT') and has_table_privilege('service_role','public.orders','UPDATE')
  and has_table_privilege('service_role','public.hotels','SELECT') and has_table_privilege('service_role','public.notification_events','SELECT')
 union all select 'payment_source_uuid_ids_preserved',count(*)=2 and coalesce(bool_and(format_type(a.atttypid,a.atttypmod)='uuid' and a.attnotnull and a.atthasdef),false)
  from (values('payment_intents'),('payment_attempts')) e(name) left join pg_attribute a on a.attrelid=to_regclass('public.'||e.name) and a.attname='id' and not a.attisdropped
 union all select 'prior_shared_support_testimonial_controls_pristine',count(*)=3 and count(distinct name)=3
  and coalesce(bool_and(not enabled and min_event_id is null and activated_at is null and source_floor is null and schema_version=1),false) from controls
 union all select 'paid_order_intent_objects_absent',to_regclass('public.task7d_paid_order_notification_control') is null
  and to_regclass('public.task7d_paid_order_notification_intents') is null
  and not exists(select 1 from pg_proc where pronamespace='public'::regnamespace and proname~'^task7d_.*paid_order')
  and not exists(select 1 from pg_trigger where tgrelid in (to_regclass('public.orders'),to_regclass('public.payment_intents'),to_regclass('public.payment_attempts')) and tgname~'task7d_.*paid_order')
 union all select 'legacy_order_notification_trigger_insert_only',count(*)=1 and coalesce(bool_and(tgenabled='O' and tgtype=5 and tgnargs=0 and not tgisinternal
  and tgfoid=to_regprocedure('public.record_operational_notification_event()') and md5(pg_get_triggerdef(oid,true))='fe515959ff76ce7d9b486ee48b5abcf8'),false)
  from pg_trigger where tgrelid=to_regclass('public.orders') and tgname='trg_orders_notification_event'
 union all select 'finalizer_and_guard_execute_roles_match_catalog',count(*)=55 and coalesce(bool_and(p.oid is not null and has_function_privilege(e.role_name,p.oid,'EXECUTE')=e.can_execute),false)
  from expected_function_roles e left join pg_proc p on p.oid=to_regprocedure('public.'||e.signature)
),
rows(section,object_identity,details) as (
 select 'context'::text,'execution'::text,jsonb_build_object('script','TASK7D_PAID_ORDER_SOURCE_PREFLIGHT_V1',
  'scope','METADATA_AND_AGGREGATES_ONLY','captured_at',clock_timestamp(),'transaction_read_only',current_setting('transaction_read_only'),'server_version',current_setting('server_version'))
 union all select 'check',name,jsonb_build_object('passed',passed) from checks
 union all select 'relation','public.'||n.name,jsonb_build_object('present',c.oid is not null,'owner',pg_get_userbyid(c.relowner),
  'rls_enabled',c.relrowsecurity,'force_rls',c.relforcerowsecurity,'policy_count',(select count(*) from pg_policy p where p.polrelid=c.oid),
  'columns',(select jsonb_agg(jsonb_build_object('name',a.attname,'position',a.attnum,'type',format_type(a.atttypid,a.atttypmod),'not_null',a.attnotnull,
   'default_present',a.atthasdef,'default_expression_md5',case when d.oid is not null then md5(pg_get_expr(d.adbin,d.adrelid)) end) order by a.attnum)
   from pg_attribute a left join pg_attrdef d on d.adrelid=a.attrelid and d.adnum=a.attnum where a.attrelid=c.oid and a.attnum>0 and not a.attisdropped))
 from names n left join pg_class c on c.oid=to_regclass('public.'||n.name)
 union all select 'policy','public.'||n.name||':'||p.polname,jsonb_build_object('command',p.polcmd,'roles',(select jsonb_agg(r.rolname order by r.rolname) from pg_roles r where r.oid=any(p.polroles)),
  'permissive',p.polpermissive,'using_md5',md5(coalesce(pg_get_expr(p.polqual,p.polrelid),'')),'check_md5',md5(coalesce(pg_get_expr(p.polwithcheck,p.polrelid),'')))
 from names n join pg_policy p on p.polrelid=to_regclass('public.'||n.name)
 union all select 'table_grant','public.'||n.name||':'||r.name,jsonb_build_object('select',has_table_privilege(r.name,'public.'||n.name,'SELECT'),
  'insert',has_table_privilege(r.name,'public.'||n.name,'INSERT'),'update',has_table_privilege(r.name,'public.'||n.name,'UPDATE'),
  'delete',has_table_privilege(r.name,'public.'||n.name,'DELETE'),'truncate',has_table_privilege(r.name,'public.'||n.name,'TRUNCATE')) from names n cross join roles r
 union all select 'role',r.rolname,jsonb_build_object('login',r.rolcanlogin,'superuser',r.rolsuper,'bypass_rls',r.rolbypassrls,'inherit',r.rolinherit,
  'create_db',r.rolcreatedb,'create_role',r.rolcreaterole,'replication',r.rolreplication,'public_schema_create',has_schema_privilege(r.rolname,'public','CREATE'))
 from pg_roles r where r.rolname in ('app_tenant_runtime','app_tenant_rpc_owner')
 union all select 'trigger','public.'||n.name||':'||t.tgname,jsonb_build_object('enabled',t.tgenabled,'type_bits',t.tgtype,'argument_count',t.tgnargs,
  'definition_md5',md5(pg_get_triggerdef(t.oid,true)),'function_identity',t.tgfoid::regprocedure::text,
  'function_definition_md5',case when p.prokind='f' then md5(pg_get_functiondef(p.oid)) end)
 from names n join pg_trigger t on t.tgrelid=to_regclass('public.'||n.name) join pg_proc p on p.oid=t.tgfoid where not t.tgisinternal
 union all select 'routine','public.'||signature,jsonb_build_object('present',oid is not null,'owner',actual_owner,'security_definer',prosecdef,
  'configuration',proconfig,'definition_md5',md5(definition),'definition_bytes',octet_length(definition),
  'execute_roles',(select jsonb_object_agg(r.name,has_function_privilege(r.name,oid,'EXECUTE')) from roles r),
  'definition',case when signature='finalize_captured_payment(uuid,text,text,text,text,bigint,text,text,text,text)' and prokind='f' and md5(definition)='43d7d6822f8e0f55764319a6326d60c0' and octet_length(definition)<=32768 then definition end) from fmeta
 union all select 'constraint','public.'||n.name||':'||c.conname,jsonb_build_object('type',c.contype,'validated',c.convalidated,
  'deferrable',c.condeferrable,'initially_deferred',c.condeferred,'definition_md5',md5(pg_get_constraintdef(c.oid,true)),
  'columns',(select jsonb_agg(a.attname order by k.ord) from unnest(c.conkey) with ordinality k(attnum,ord) join pg_attribute a on a.attrelid=c.conrelid and a.attnum=k.attnum),
  'referenced_relation',case when c.confrelid<>0 then c.confrelid::regclass::text end)
 from names n join pg_constraint c on c.conrelid=to_regclass('public.'||n.name)
 union all select 'index','public.'||ci.relname,jsonb_build_object('table',n.name,'unique',i.indisunique,'primary',i.indisprimary,'ready',i.indisready,
  'valid',i.indisvalid,'definition_md5',md5(pg_get_indexdef(i.indexrelid)),'predicate_md5',case when i.indpred is not null then md5(pg_get_expr(i.indpred,i.indrelid)) end)
 from names n join pg_index i on i.indrelid=to_regclass('public.'||n.name) join pg_class ci on ci.oid=i.indexrelid
 union all select 'control',name,jsonb_build_object('enabled',enabled,'min_event_id',min_event_id::text,'activated_at',activated_at,'schema_version',schema_version,'source_floor',source_floor::text) from controls

 union all select 'optional_relation','public.'||name,jsonb_build_object('present',to_regclass('public.'||name) is not null)
 from (values('task7d_staff_round_notification_control'),('task7d_staff_round_notification_intents')) e(name)
 union all select 'queue_metric','payment_intents_total',jsonb_build_object('count',count(*)) from public.payment_intents
 union all select 'queue_metric','accepted_payment_attempts_total',jsonb_build_object('count',count(*)) from public.payment_attempts where accepted
 union all select 'queue_metric','paid_linked_orders_total',jsonb_build_object('count',count(distinct o.id))
 from public.orders o join public.payment_intents p on p.business_order_id=o.id::text and p.hotel_slug=o.hotel_slug
  and p.tenant_id=o.tenant_id and p.property_id=o.property_id where lower(coalesce(o.payment_status,''))='paid'
 union all select 'queue_metric','linked_initial_order_cards_below_shared_floor',jsonb_build_object('count',count(*))
 from linked_order_cards c where c.event_id<(select min_event_id from public.task7d_notification_worker_control where singleton)
 union all select 'queue_metric','unpaid_linked_initial_order_cards_total',jsonb_build_object('count',count(*))
 from linked_order_cards where payment_status<>'paid'
)
select section,object_identity,details from rows order by section,object_identity;
commit;
