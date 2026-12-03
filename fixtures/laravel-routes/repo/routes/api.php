<?php

use App\Http\Controllers\Admin\OrderController as AdminOrderController;
use App\Http\Controllers\InvoiceController;
use App\Http\Controllers\OrderController;
use Illuminate\Support\Facades\Route;

Route::get('/orders/{id}', [OrderController::class, 'show']);
Route::prefix('v1')->group(function () {
    Route::post('/orders', [OrderController::class, 'store'])->name('orders.store');
    Route::get('/ping', function () {
        return 'pong';
    });
});
Route::apiResource('invoices', InvoiceController::class);
Route::apiResource('invoices.lines', InvoiceController::class)->only(['index']);
Route::controller(OrderController::class)->group(function () {
    Route::get('/orders', 'index');
    Route::put('/orders/{id?}', 'update');
});
Route::get('/legacy/{id}', 'OrderController@show');
Route::match(['get', 'post'], '/hook', InvoiceController::class);
Route::group(['prefix' => 'admin'], function () {
    Route::get('/orders/{id}', [AdminOrderController::class, 'show']);
});
Route::get('/dynamic', [$controller, 'show']);
Route::get('/ghost', [GhostController::class, 'show']);
