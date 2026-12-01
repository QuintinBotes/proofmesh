class IndexWidgetsOwner < ActiveRecord::Migration[7.1]
  disable_ddl_transaction!

  def change
    add_index :widgets, :owner_id, unique: true, algorithm: :concurrently
    execute "UPDATE widgets SET region = 'eu'"
    reversible do |dir|
      dir.up { add_reference :widgets, :batch, index: false }
      dir.down { remove_reference :widgets, :batch }
    end
  end
end
