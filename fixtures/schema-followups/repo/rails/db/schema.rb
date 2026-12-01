ActiveRecord::Schema[7.1].define(version: 2024_03_01_000000) do
  create_table "gadgets", force: :cascade do |t|
    t.string "label", null: false
    t.integer "owner_id"
    t.datetime "created_at", null: false
    t.index ["label"], name: "index_gadgets_on_label", unique: true
  end

  create_table "tags", id: false, force: :cascade do |t|
    t.string "name", null: false
  end

  add_foreign_key "gadgets", "owners"
end
