class CreateWidgets < ActiveRecord::Migration[7.1]
  def change
    create_table :widgets do |t|
      t.string :name, null: false
      t.integer :weight
      t.string :legacy
      t.references :owner, foreign_key: true, null: false
      t.timestamps
      t.index :weight
    end
    add_index :widgets, :name
  end
end
