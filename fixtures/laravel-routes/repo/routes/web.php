<?php

use App\Http\Controllers\OrderController;
use Illuminate\Support\Facades\Route;

Route::get('/', fn () => view('welcome'));
Route::get('/orders/{order}', [OrderController::class, 'show']);
Route::resource('orders', OrderController::class)->only(['index', 'destroy']);
