class TuneWidgets < ActiveRecord::Migration[7.1]
  def up
    add_index :widgets, :weight, name: "index_widgets_on_weight_again"
    add_column :widgets, :sku, :string, null: false
    add_column :widgets, :region, :string, null: false, default: "eu"
    change_column_null :widgets, :weight, false
    change_column :widgets, :name, :text
    rename_column :widgets, :name, :title
    remove_column :widgets, :legacy
    execute "UPDATE widgets SET sku = 'none'"
  end

  def down
    remove_column :widgets, :sku
  end
end
